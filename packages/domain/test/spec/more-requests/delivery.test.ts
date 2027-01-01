/*
 * Delivery receipt and Check with shopper for an item to be added and for a topic, written from the
 * request states and timers of the specification, which are the same for every kind of request:
 * DELIVERED only after a render receipt for that card, one transition and one card per request, no
 * change after a terminal state, and DISCUSS that stays open without resetting the 120 seconds.
 */
import { describe, expect, test } from 'vitest';

import { FIRST_REQUEST_VERSION } from '../../../src/requests/index.js';
import {
  Checkout,
  EVERY_ASK,
  EVERY_ENDING,
  EVERY_TOPIC,
  FILTER_COFFEE,
  TEA,
  addition,
  announcedStatuses,
  cardsIn,
  commandsIn,
  effectsOf,
  expectApplied,
  expectNoChange,
  must,
  publishedChanges,
  publishedIn,
  receiptNotices,
} from './checkout-harness.js';

describe('[T07] delivery receipt of an addition and of a topic', () => {
  test.each(EVERY_ASK)(
    '[T07] $name is QUEUED once sent, and DELIVERED only after a receipt for that request',
    async (ask) => {
      const c = new Checkout();
      const drafted = c.draft(ask);
      expectApplied(drafted, 'The draft');
      expect(c.book.open, 'a draft is no request').toBeNull();
      expect(cardsIn(effectsOf(drafted)), 'a draft has no card').toEqual([]);

      const sent = c.submit();

      expectApplied(sent, 'The submit');
      const queued = must(c.book.open, 'the open request').request;
      const { requestId } = queued;
      expect(queued).toMatchObject({
        status: 'QUEUED',
        version: FIRST_REQUEST_VERSION,
        decision: null,
        commandId: null,
      });
      expect(queued.timestamps.queuedAt).toBe(c.now);
      expect(
        cardsIn(effectsOf(sent)).map(({ delivery, card }) => [delivery, card.requestId]),
      ).toEqual([['new', requestId]]);

      await c.advanceBy(4_000);
      expectNoChange(c.receipt(c.bench.ids.requestId()), c.book, 'A receipt for another request');
      expect(c.status(requestId)).toBe('QUEUED');
      expect(announcedStatuses(c.effectsSince(), requestId)).toEqual(['QUEUED']);

      const step = c.receipt(requestId);

      expectApplied(step, 'The receipt');
      expect(c.request(requestId)).toMatchObject({
        status: 'DELIVERED',
        version: queued.version + 1,
      });
      expect(c.book.open?.request.requestId).toBe(requestId);
      const effects = effectsOf(step);
      expect(announcedStatuses(effects, requestId)).toEqual(['DELIVERED']);
      expect(publishedChanges(effects)).toEqual([['QUEUED', 'DELIVERED']]);
      expect(
        cardsIn(effects).map(({ delivery, card }) => [delivery, card.requestId, card.status]),
      ).toEqual([['update', requestId, 'DELIVERED']]);
      expect(c.emitted).toEqual([]);
    },
  );

  test.each(EVERY_ASK)(
    '[T07] a second receipt for $name causes no second transition and no second card',
    (ask) => {
      const c = new Checkout();
      const id = c.send(ask);
      expectApplied(c.receipt(id), 'The first receipt');
      const { book } = c;

      const second = c.receipt(id);

      expect(second.outcome).toBe('ignored');
      expectNoChange(second, book, 'A second receipt');
      const all = c.effectsSince();
      expect(announcedStatuses(all, id)).toEqual(['QUEUED', 'DELIVERED']);
      expect(cardsIn(all).filter(({ delivery }) => delivery === 'new')).toHaveLength(1);
    },
  );

  test.each(EVERY_ENDING)(
    '[T07] $name: a late receipt never changes the terminal request',
    async ({ ask, ending }) => {
      const c = new Checkout();
      const id = c.send(ask);
      await ending.run(c, id);
      expect(c.status(id)).toBe(ending.status);
      const { book } = c;

      const late = c.receipt(id);

      expect(late.outcome).toBe('ignored');
      expectNoChange(late, book, 'A late receipt');
      expect(announcedStatuses(c.effectsSince(), id)).not.toContain('DELIVERED');
    },
  );

  test.each(EVERY_ASK)('[T07] a late receipt never moves $name out of DISCUSS', (ask) => {
    const c = new Checkout();
    const id = c.send(ask);
    expectApplied(c.discuss(id), 'Check with shopper');
    const { book } = c;

    const late = c.receipt(id);

    expect(late.outcome).toBe('ignored');
    expectNoChange(late, book, 'A late receipt');
    expect(c.status(id)).toBe('DISCUSS');
  });

  test.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[T07] a late receipt never moves an addition out of %s',
    async (status) => {
      const c = new Checkout();
      const id = c.send(addition());
      c.approvedButHeld(id);
      if (status === 'UNCERTAIN') await c.advanceBy(10_000);
      expect(c.status(id)).toBe(status);
      const { book } = c;

      const late = c.receipt(id);

      expect(late.outcome).toBe('ignored');
      expectNoChange(late, book, 'A late receipt');
    },
  );

  test.each(EVERY_ASK)(
    '[T07] without a receipt for $name, the acknowledgement is reported outstanding once, 5 seconds after QUEUED',
    async (ask) => {
      const c = new Checkout();
      const id = c.send(ask);

      await c.advanceBy(4_999);
      expect(receiptNotices(c.effectsSince(), id)).toBe(0);
      await c.advanceBy(1);
      expect(receiptNotices(c.effectsSince(), id)).toBe(1);
      expect(c.status(id)).toBe('QUEUED');

      await c.advanceBy(3_000);
      expectApplied(c.receipt(id), 'The receipt at 8 seconds');
      await c.advanceBy(60_000);
      expect(c.status(id)).toBe('DELIVERED');
      expect(receiptNotices(c.effectsSince(), id)).toBe(1);
    },
  );
});

describe('[T07] Check with shopper on an addition and on a topic', () => {
  test.each(EVERY_ASK)(
    '[T07] Check with shopper on $name gives DISCUSS: the request stays open and still expires 120 seconds after QUEUED',
    async (ask) => {
      const c = new Checkout();
      const id = c.send(ask);
      const { queuedAt } = c.request(id).timestamps;
      await c.advanceBy(1_000);
      expectApplied(c.receipt(id), 'The receipt');
      await c.advanceTo(queuedAt + 100_000);

      const step = c.discuss(id);

      expectApplied(step, 'Check with shopper');
      expect(c.request(id)).toMatchObject({
        status: 'DISCUSS',
        decision: 'discuss',
        commandId: null,
      });
      expect(c.book.open?.request.requestId).toBe(id);
      expect(announcedStatuses(effectsOf(step), id)).toEqual(['DISCUSS']);
      // The cashier can still decide.
      const { actions } = c.card(id);
      expect(actions).toContain('Decline');
      expect(actions).toContain(ask.kind === 'addition' ? 'ApplyRequest' : 'CloseReview');

      const { book } = c;
      const again = c.discuss(id);
      expect(again.outcome).toBe('ignored');
      expectNoChange(again, book, 'A second Check with shopper');

      await c.advanceTo(queuedAt + 119_999);
      expect(c.status(id)).toBe('DISCUSS');
      await c.advanceTo(queuedAt + 120_000);
      expect(c.request(id)).toMatchObject({ status: 'EXPIRED', expiredReason: 'timeout' });
      expect(c.book.open).toBeNull();
      expect(commandsIn(c.effectsSince())).toEqual([]);
    },
  );
});

describe('[T07] one card for the whole life of a request', () => {
  test.each(EVERY_ENDING)(
    '[T07] $name: one new card, then only updates of that card, all with the ID of the request',
    async ({ ask, ending }) => {
      const c = new Checkout();
      const id = c.open(ask, 'DISCUSS');
      await ending.run(c, id);
      expect(c.status(id)).toBe(ending.status);

      const shown = cardsIn(c.effectsSince());
      expect(shown.map(({ delivery }) => delivery)).toEqual([
        'new',
        ...shown.slice(1).map(() => 'update'),
      ]);
      expect(shown.map(({ card }) => card.status)).toEqual(c.statusesOf(id));
      for (const { card } of shown) expect(card.requestId).toBe(id);
      const events = publishedIn(c.effectsSince());
      for (const event of events) expect(event.requestId).toBe(id);
      expect(shown.at(-1)?.card).toMatchObject({ status: ending.status, actions: [] });
    },
  );

  test('[T07] the card of an addition shows the item, its size and price and how many, and names no line and no quantity of today', () => {
    const c = new Checkout();
    const id = c.send(addition(3));

    const card = c.card(id);

    expect(card).toMatchObject({
      requestId: id,
      kind: 'addItem',
      itemName: 'Filter coffee',
      size: '200 g',
      unitPricePaise: 26_000,
      requestedQuantity: 3,
      status: 'QUEUED',
    });
    expect(new Set(card.actions)).toEqual(new Set(['ApplyRequest', 'Discuss', 'Decline']));
    for (const field of ['lineId', 'expectedLineVersion', 'existingQuantity']) {
      expect(Object.hasOwn(card, field), field).toBe(false);
    }
    expect(c.activeLines(FILTER_COFFEE)).toEqual([]);
  });

  test.each(EVERY_TOPIC)(
    '[T07] the card of $name shows the topic and its item if it has one, and no price, quantity or approval',
    (ask) => {
      const c = new Checkout();
      const id = c.send(ask);

      const card = c.card(id);

      expect(card).toMatchObject({ requestId: id, kind: 'topic', topic: ask.topic });
      expect(new Set(card.actions)).toEqual(new Set(['CloseReview', 'Discuss', 'Decline']));
      if (ask.kind === 'lineTopic') {
        const { lineId } = c.line(TEA);
        expect(card).toMatchObject({ itemName: 'Tea', size: '250 g', lineId });
      } else {
        for (const field of ['itemName', 'size', 'lineId']) {
          expect(Object.hasOwn(card, field), field).toBe(false);
        }
      }
      for (const field of ['unitPricePaise', 'existingQuantity', 'requestedQuantity']) {
        expect(Object.hasOwn(card, field), field).toBe(false);
      }
    },
  );
});
