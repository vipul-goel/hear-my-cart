/*
 * Write outcomes of a request to add an item of the store, written from the request states, the
 * deadlines and the rule that an addition is verified only by a matching register update. An
 * approval sends one conditional command; nothing is claimed until a live snapshot later than the
 * request shows an active line of the item with exactly the quantity asked for; a possibly applied
 * write is never sent again; an UNCERTAIN addition blocks Ready.
 */
import type { Basket, FailedReason } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { CommandRejection } from '../../../src/commands/api.js';
import type { Settlement } from '../../../src/reconcile/api.js';
import {
  Checkout,
  FILTER_COFFEE,
  TEA,
  UNAPPROVED,
  addition,
  announcedStatuses,
  deepCopy,
  effectsOf,
  expectApplied,
  expectNoChange,
  itemIn,
  losingRequestWrites,
  must,
  nextGenerationCopy,
  otherBasketCopy,
  reasonOf,
  staleCopy,
} from './checkout-harness.js';

describe('[T08] the approval of an addition', () => {
  const cases = UNAPPROVED.flatMap((status) =>
    [1, 2, 99].map((quantity) => ({ status, quantity })),
  );

  test.each(cases)(
    '[T08] approving an addition of $quantity while $status emits exactly one AddItem bound to the request, and the request is APPROVED_PENDING until the register shows it',
    async ({ status, quantity }) => {
      const c = new Checkout();
      const id = c.open(addition(quantity), status);
      const before = deepCopy(c.basket);

      const command = c.approvedButHeld(id);

      const { commandId } = c.request(id);
      expect(command).toEqual({
        type: 'AddItem',
        commandId,
        basketId: before.id,
        generation: before.generation,
        requestId: id,
        sku: FILTER_COFFEE,
        variant: 'std',
        absoluteQuantity: quantity,
      });
      expect(c.request(id)).toMatchObject({ status: 'APPROVED_PENDING', decision: 'approved' });
      expect(c.card(id).actions).toEqual([]);
      expect(c.basket, 'an approval is no write').toEqual(before);

      c.perform(command);
      await c.settle();

      expect(c.activeLines(FILTER_COFFEE)).toHaveLength(1);
      expect(c.line(FILTER_COFFEE)).toMatchObject({
        quantity,
        version: 1,
        unitPricePaise: 26_000,
        discountPaise: 0,
      });
      expect(c.basket.totalPaise).toBe(114_000 + quantity * 26_000);
      expect(c.request(id)).toMatchObject({
        status: 'VERIFIED',
        origin: 'COMMAND',
        observed: itemIn(c.basket, FILTER_COFFEE),
      });
      await c.expectWrittenOnce(id, command);
    },
  );

  test('[T08] an addition is approved or declined, never closed as reviewed', () => {
    const c = new Checkout();
    const id = c.open(addition());
    const { book } = c;

    const step = c.done(id);

    expect(reasonOf(step)).toBe('notAllowed');
    expectNoChange(step, book, 'Reviewed, no change');
  });
});

describe('[T08] a delayed addition', () => {
  test('[T08] a write delayed past two seconds is announced as awaited at two seconds and claimed only once it commits', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    c.setFault({ kind: 'delay', delayMs: 5_000 });
    const command = c.approved(id);
    const approvedAt = c.now;

    await c.advanceBy(1_999);
    expect(c.waitingNoticesAt(id)).toEqual([]);
    await c.advanceBy(1);
    expect(c.waitingNoticesAt(id)).toEqual([approvedAt + 2_000]);
    await c.advanceBy(2_999);
    expect(c.status(id)).toBe('APPROVED_PENDING');
    expect(c.activeLines(FILTER_COFFEE)).toEqual([]);
    expect(c.heardStatusAt(id, 'VERIFIED')).toEqual([]);

    await c.advanceBy(1);

    expect(c.request(id)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(c.heardStatusAt(id, 'VERIFIED')).toEqual([approvedAt + 5_000]);
    await c.expectWrittenOnce(id, command);
    expect(c.statusesOf(id)).toEqual(['QUEUED', 'DELIVERED', 'APPROVED_PENDING', 'VERIFIED']);
  });

  test('[T08] ten seconds without a verified result give UNCERTAIN, which blocks Ready until the commit verifies the addition', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    c.setFault({ kind: 'delay', delayMs: 15_000 });
    const command = c.approved(id);
    const approvedAt = c.now;

    await c.advanceBy(9_999);
    expect(c.status(id)).toBe('APPROVED_PENDING');
    await c.advanceBy(1);
    expect(c.status(id)).toBe('UNCERTAIN');
    expect(c.heardStatusAt(id, 'UNCERTAIN')).toEqual([approvedAt + 10_000]);
    expect(c.activeLines(FILTER_COFFEE)).toEqual([]);

    expect(c.ready()).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });
    expect(c.basket.state).toBe('SCANNING');

    await c.advanceBy(5_000);
    expect(c.request(id)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: itemIn(c.basket, FILTER_COFFEE),
    });
    expectApplied(c.ready(), 'Ready once the addition is verified');
    await c.expectWrittenOnce(id, command);
    expect(announcedStatuses(c.effectsSince(), id)).toEqual([
      'QUEUED',
      'DELIVERED',
      'UNCERTAIN',
      'VERIFIED',
    ]);
  });
});

describe('[T08] a rejected addition', () => {
  const rejections: readonly {
    readonly rejection: CommandRejection;
    readonly failed: FailedReason;
  }[] = [
    { rejection: 'basketClosed', failed: 'basketClosed' },
    { rejection: 'staleGeneration', failed: 'basketClosed' },
    { rejection: 'quantityOutOfRange', failed: 'quantityOutOfRange' },
    { rejection: 'unknownItem', failed: 'registerRejected' },
    { rejection: 'amountUnsafe', failed: 'registerRejected' },
  ];

  test.each(rejections)(
    '[T08] a write rejected with $rejection fails the addition with $failed, announced once; a later scan by hand never verifies it',
    async ({ rejection, failed }) => {
      const c = new Checkout();
      const id = c.open(addition());
      const before = deepCopy(c.basket);
      c.setFault({ kind: 'reject', rejection });

      const command = c.approved(id);
      await c.settle();

      expect(c.request(id)).toMatchObject({
        status: 'FAILED',
        failedReason: failed,
        origin: null,
      });
      expect(c.heardStatusAt(id, 'FAILED')).toHaveLength(1);
      expect(c.basket).toEqual(before);

      c.setFault({ kind: 'none' });
      await c.scan(FILTER_COFFEE);
      expect(c.reconcileRequest(id)).toEqual({ verdict: 'pending', reason: 'notOpen' });
      expect(c.status(id)).toBe('FAILED');
      await c.expectWrittenOnce(id, command);
    },
  );

  const onTheBill = [
    { shown: 'exactly what was asked for', scans: 1, removed: false, status: 'VERIFIED' },
    { shown: 'another quantity', scans: 2, removed: false, status: 'STALE' },
    { shown: 'no active line any more', scans: 1, removed: true, status: 'STALE' },
  ] as const;

  test.each(onTheBill)(
    '[T08] a write rejected because the item is on the bill never fails the addition: with $shown it is $status',
    async ({ scans, removed, status }) => {
      const c = new Checkout();
      const id = c.open(addition());
      const command = c.approvedButHeld(id);
      for (let scan = 0; scan < scans; scan += 1) await c.scan(FILTER_COFFEE);
      if (removed) await c.setByHand(FILTER_COFFEE, 0);
      expect(c.status(id)).toBe('APPROVED_PENDING');
      const before = deepCopy(c.basket);

      c.setFault({ kind: 'reject', rejection: 'itemOnBill' });
      c.perform(command);
      await c.settle();

      expect(c.request(id)).toMatchObject({
        status,
        origin: status === 'VERIFIED' ? 'MANUAL' : null,
        failedReason: null,
      });
      expect(c.statusesOf(id)).not.toContain('FAILED');
      expect(c.basket).toEqual(before);
    },
  );
});

describe('[T08] an addition whose outcome is unknown', () => {
  test('[T08] a write applied with its confirmation lost settles nothing while APPROVED_PENDING, and is reconciled from the fresh snapshot once UNCERTAIN', async () => {
    const c = new Checkout();
    const id = c.open(addition(2));
    c.setFault({ kind: 'appliedUnconfirmed' });
    const command = c.approved(id);
    await c.settle();

    expect(c.executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
    expect(c.line(FILTER_COFFEE).quantity, 'the register did apply it').toBe(2);
    expect(c.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'unconfirmed' });
    await c.advanceBy(9_999);
    expect(c.status(id)).toBe('APPROVED_PENDING');
    expect(c.heardStatusAt(id, 'VERIFIED')).toEqual([]);

    await c.advanceBy(1);

    expect(c.request(id)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: itemIn(c.basket, FILTER_COFFEE),
    });
    expect(c.statusesOf(id)).toEqual([
      'QUEUED',
      'DELIVERED',
      'APPROVED_PENDING',
      'UNCERTAIN',
      'VERIFIED',
    ]);
    await c.expectWrittenOnce(id, command);
    expect(c.line(FILTER_COFFEE).quantity, 'added once').toBe(2);
  });

  test('[T08] a write that never reached the register leaves the addition UNCERTAIN, blocking Ready, until a later snapshot shows exactly the quantity', async () => {
    const c = new Checkout({ port: losingRequestWrites });
    const id = c.open(addition(2));
    const command = c.approved(id);
    await c.advanceBy(10_000);
    expect(c.status(id)).toBe('UNCERTAIN');

    await c.scan(TEA);
    await c.advanceBy(130_000);
    expect(c.status(id), 'no time and no other item settles it').toBe('UNCERTAIN');
    expect(c.ready()).toMatchObject({ outcome: 'rejected', reason: 'requestOpen' });

    // One packet is not what was asked for, and proves nothing about the lost write.
    await c.scan(FILTER_COFFEE);
    expect(c.status(id)).toBe('UNCERTAIN');
    expect(c.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'unconfirmed' });

    await c.scan(FILTER_COFFEE);

    expect(c.request(id)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: itemIn(c.basket, FILTER_COFFEE),
    });
    await c.expectWrittenOnce(id, command);
    expect(c.line(FILTER_COFFEE).quantity).toBe(2);
  });
});

interface UnmatchedCase {
  readonly name: string;
  readonly view: (c: Checkout) => (basket: Basket) => Basket;
}

const UNMATCHED: readonly UnmatchedCase[] = [
  { name: 'a snapshot from a stale source', view: () => staleCopy },
  {
    name: 'a snapshot older than the write',
    view: (c) => {
      const older = c.basket;
      return () => older;
    },
  },
  { name: 'a snapshot of another basket', view: () => otherBasketCopy },
  { name: 'a snapshot of another generation', view: () => nextGenerationCopy },
];

describe('[T08] no claim of success until a matched snapshot', () => {
  test.each(UNMATCHED)(
    '[T08] $name settles nothing after the write applied; the fresh one then verifies the addition',
    async ({ view }) => {
      const c = new Checkout();
      const id = c.open(addition());
      c.viewAs(view(c));
      const command = c.approved(id);
      await c.settle();
      expect(c.executor.recorded(command.commandId)).toMatchObject({ outcome: 'applied' });
      expect(c.status(id)).toBe('APPROVED_PENDING');
      expect(c.reconcileOpen().verdict).toBe('pending');
      expect(c.heardStatusAt(id, 'VERIFIED')).toEqual([]);

      c.viewLive();
      c.reconcileOpen();

      expect(c.request(id)).toMatchObject({
        status: 'VERIFIED',
        origin: 'COMMAND',
        observed: itemIn(c.basket, FILTER_COFFEE),
      });
      await c.expectWrittenOnce(id, command);
    },
  );

  test('[T08] while the source is stale, a scan by hand does not verify the addition; once it is live, it does', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    c.sourceHealth = 'stale';

    await c.scan(FILTER_COFFEE);
    expect(c.status(id)).toBe('DELIVERED');
    expect(c.reconcileOpen()).toEqual({ verdict: 'pending', reason: 'sourceStale' });

    c.sourceHealth = 'live';
    c.reconcileOpen();
    expect(c.request(id)).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL' });
  });

  /** Filter coffee was on the bill and was removed: an older snapshot still shows one packet. */
  async function afterARemoval(): Promise<{ readonly c: Checkout; readonly earlier: Basket }> {
    const c = new Checkout({ port: losingRequestWrites });
    await c.scan(FILTER_COFFEE);
    const earlier = c.basket;
    await c.setByHand(FILTER_COFFEE, 0);
    expect(itemIn(earlier, FILTER_COFFEE).activeLine?.quantity).toBe(1);
    return { c, earlier };
  }

  test.each(UNAPPROVED)(
    '[T08] an older snapshot that shows the item from before its removal never verifies a %s addition',
    async (status) => {
      const { c, earlier } = await afterARemoval();
      const id = c.open(addition(), status);

      expect(c.reconcileOpen(earlier)).toEqual({ verdict: 'pending', reason: 'snapshotBehind' });
      expect(c.reconcileOpen().verdict).toBe('pending');
      expect(c.status(id)).toBe(status);
    },
  );

  test('[T08] an older snapshot that shows the item from before its removal never verifies an addition whose outcome is unknown', async () => {
    const { c, earlier } = await afterARemoval();
    const id = c.open(addition());
    c.approved(id);
    await c.settle();
    expect(c.reconcileOpen(earlier).verdict).toBe('pending');
    expect(c.status(id)).toBe('APPROVED_PENDING');

    await c.advanceBy(10_000);
    expect(c.reconcileOpen(earlier).verdict).toBe('pending');
    expect(c.status(id)).toBe('UNCERTAIN');
  });

  test('[T08] the request book itself refuses a result for an addition that the evidence does not carry', async () => {
    const { c, earlier } = await afterARemoval();
    const id = c.open(addition());
    const now = c.basket;
    const later = { ...itemIn(earlier, FILTER_COFFEE), revision: now.revision + 1 };
    const line = must(later.activeLine, 'the line the earlier snapshot shows');
    const unproven: readonly (readonly [string, Settlement])[] = [
      [
        'an older snapshot',
        { verdict: 'verified', origin: 'MANUAL', observed: itemIn(earlier, FILTER_COFFEE) },
      ],
      [
        'the snapshot of the moment it was sent',
        { verdict: 'verified', origin: 'MANUAL', observed: { ...later, revision: now.revision } },
      ],
      [
        'no active line',
        { verdict: 'verified', origin: 'MANUAL', observed: { ...later, activeLine: null } },
      ],
      [
        'another quantity',
        {
          verdict: 'verified',
          origin: 'MANUAL',
          observed: { ...later, activeLine: { ...line, quantity: 2 } },
        },
      ],
      ['a conflict where the bill shows what was asked', { verdict: 'stale', observed: later }],
      [
        'a command before any approval',
        { verdict: 'verified', origin: 'COMMAND', observed: later },
      ],
      ['a failure before any approval', { verdict: 'failed', reason: 'registerRejected' }],
      [
        'an observed line in place of the item',
        {
          verdict: 'verified',
          origin: 'MANUAL',
          observed: {
            revision: later.revision,
            lineVersion: line.lineVersion,
            quantity: 1,
            discountPaise: 0,
          },
        },
      ],
    ];

    for (const [what, settlement] of unproven) {
      const { book } = c;
      const step = c.dispatch({ type: 'settle', requestId: id, settlement });
      expect(reasonOf(step), what).toBe('unproven');
      expect(effectsOf(step), what).toEqual([]);
      expectNoChange(step, book, what);
    }
  });
});

describe('[T08] an applied addition that the bill no longer shows', () => {
  test.each([0, 3])(
    '[T08] the write applied, and the cashier set the new line to %d before a snapshot arrived: the addition is STALE and does not stay open',
    async (quantity) => {
      const c = new Checkout();
      const id = c.open(addition());
      const command = c.approvedButHeld(id);
      await c.unseen(async () => {
        c.perform(command);
        await c.settle();
        await c.setByHand(FILTER_COFFEE, quantity);
      });
      expect(c.status(id)).toBe('APPROVED_PENDING');

      c.reconcileOpen();

      expect(c.request(id)).toMatchObject({
        status: 'STALE',
        origin: null,
        observed: itemIn(c.basket, FILTER_COFFEE),
      });
      expect(c.book.open).toBeNull();
      await c.expectWrittenOnce(id, command);
    },
  );
});
