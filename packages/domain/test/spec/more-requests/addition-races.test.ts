/*
 * Races of a request to add an item, written from the race rules. The cashier's own scan can do
 * what was asked before or after the approval; the command then finds the item on the bill, is
 * refused by its guard and never adds to the line that is there. Approval and withdrawal compete
 * in one serial queue. An item with an active line is no addition, neither when it is drafted nor
 * when it is sent.
 */
import { describe, expect, test } from 'vitest';

import type { RegisterCommand } from '../../../src/commands/api.js';
import {
  Checkout,
  FILTER_COFFEE,
  RICE,
  STATUSES_TO,
  TEA,
  UNAPPROVED,
  addition,
  cardsIn,
  commandsIn,
  deepCopy,
  effectsOf,
  expectApplied,
  expectNoChange,
  gate,
  itemIn,
  must,
  reasonOf,
  topicAbout,
  topicAlone,
  type Ask,
  type RequestStep,
} from './checkout-harness.js';

/** The cashier scans filter coffee this many times. */
async function scanTimes(c: Checkout, times: number): Promise<void> {
  for (let scan = 0; scan < times; scan += 1) await c.scan(FILTER_COFFEE);
}

describe("[T09] the cashier's own scans before the approval of an addition", () => {
  const cases = [
    { asked: 1, scans: 1, ends: 'VERIFIED' },
    { asked: 2, scans: 2, ends: 'VERIFIED' },
    { asked: 1, scans: 2, ends: 'STALE' },
    { asked: 3, scans: 2, ends: 'STALE' },
  ] as const;

  test.each(cases.flatMap((each) => UNAPPROVED.map((status) => ({ status, ...each }))))(
    '[T09] $asked asked for and $scans on the bill by hand while $status: $ends, no write for the request, and an approval after that is refused',
    async ({ status, asked, scans, ends }) => {
      const c = new Checkout();
      const id = c.open(addition(asked), status);
      const shown = c.request(id).version;

      await c.asOneSnapshot(() => scanTimes(c, scans));

      expect(c.request(id)).toMatchObject({
        status: ends,
        origin: ends === 'VERIFIED' ? 'MANUAL' : null,
        commandId: null,
        observed: itemIn(c.basket, FILTER_COFFEE),
      });
      expect(c.heardStatusAt(id, ends)).toEqual([c.now]);
      const bill = deepCopy(c.basket);

      c.expectApprovalRefused(id, shown);
      c.expectApprovalRefused(id);
      await c.advanceBy(130_000);

      expect(c.emitted).toEqual([]);
      expect(c.writesFor(id)).toEqual([]);
      expect(c.basket).toEqual(bill);
      expect(c.activeLines(FILTER_COFFEE).map((line) => line.quantity)).toEqual([scans]);
      expect(c.statusesOf(id)).toEqual([...STATUSES_TO[status], ends]);
    },
  );

  test('[T09] the first scan of two already makes a request for two STALE, since the bill then shows another quantity', async () => {
    const c = new Checkout();
    const id = c.open(addition(2));
    await c.scan(FILTER_COFFEE);
    expect(c.status(id)).toBe('STALE');
  });

  test('[T09] an approval that arrives before the request has heard of the scan is refused and emits nothing', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    await c.unseen(() => c.scan(FILTER_COFFEE));
    expect(c.status(id)).toBe('DELIVERED');

    expect(reasonOf(c.expectApprovalRefused(id))).toBe('lineChanged');

    expect(c.emitted).toEqual([]);
    c.reconcileOpen();
    expect(c.request(id)).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL' });
    expect(c.line(FILTER_COFFEE).quantity).toBe(1);
  });
});

describe('[T09] an addition approved while the item came on the bill', () => {
  test.each([
    { asked: 1, scans: 1, ends: 'VERIFIED' },
    { asked: 2, scans: 2, ends: 'VERIFIED' },
    { asked: 1, scans: 2, ends: 'STALE' },
    { asked: 2, scans: 1, ends: 'STALE' },
  ] as const)(
    '[T09] $asked approved, $scans scanned first: the command is refused by its guard, the bill keeps one active line of $scans, and the request is $ends',
    async ({ asked, scans, ends }) => {
      const c = new Checkout();
      const id = c.open(addition(asked));
      const command = c.approvedButHeld(id);
      await scanTimes(c, scans);
      expect(c.status(id), 'the command has no result yet').toBe('APPROVED_PENDING');
      const bill = deepCopy(c.basket);

      const write = c.perform(command);
      await c.settle();

      expect(await write.promise).toEqual({ outcome: 'rejected', rejection: 'itemOnBill' });
      expect(c.basket).toEqual(bill);
      expect(c.activeLines(FILTER_COFFEE).map((line) => line.quantity)).toEqual([scans]);
      expect(c.request(id)).toMatchObject({
        status: ends,
        origin: ends === 'VERIFIED' ? 'MANUAL' : null,
        failedReason: null,
        observed: itemIn(bill, FILTER_COFFEE),
      });
      await c.expectWrittenOnce(id, command);
      expect(c.appliedAdditions()).toEqual([]);
    },
  );
});

describe('[T09] an item that was removed earlier', () => {
  test('[T09] rice with its offer is removed and added again: a new line without the offer, and the old one stays a tombstone', async () => {
    const c = new Checkout();
    await c.offerByHand();
    const old = c.line(RICE);
    expect(old.discountPaise).toBe(4_000);
    await c.setByHand(RICE, 0);
    const tombstone = c.lineById(old.lineId);
    expect(tombstone.quantity).toBe(0);

    const id = c.open(addition(2, RICE));
    expect(c.status(id), 'a tombstone is no active line').toBe('DELIVERED');
    c.approved(id);
    await c.settle();

    const added = c.line(RICE);
    expect(added.lineId).not.toBe(old.lineId);
    expect(added).toMatchObject({
      quantity: 2,
      version: 1,
      unitPricePaise: 40_000,
      discountPaise: 0,
    });
    expect(c.lineById(old.lineId)).toEqual(tombstone);
    expect(c.request(id)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { activeLine: { lineId: added.lineId } },
    });
    expect(c.basket.totalPaise).toBe(114_000 - 40_000 + 80_000);
  });
});

describe('[T09] an unrelated scan', () => {
  test.each(UNAPPROVED)(
    '[T09] a tea scan changes the revision and not a %s addition, which is then approved and verified',
    async (status) => {
      const c = new Checkout();
      const id = c.open(addition(), status);
      const request = deepCopy(c.request(id));
      const { revision } = c.basket;

      await c.scan(TEA);

      expect(c.basket.revision).toBeGreaterThan(revision);
      expect(c.request(id)).toEqual(request);

      const command = c.approved(id);
      await c.settle();
      expect(c.request(id)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      expect(c.basket.totalPaise).toBe(114_000 + 16_000 + 26_000);
      await c.expectWrittenOnce(id, command);
    },
  );
});

describe('[T09] approval of an addition racing its withdrawal', () => {
  test.each([
    { first: 'approve', second: 'withdraw', ends: 'VERIFIED', added: 1 },
    { first: 'withdraw', second: 'approve', ends: 'WITHDRAWN', added: 0 },
  ] as const)(
    '[T09] $first queued before $second in one serial queue: only the first succeeds, and the request ends $ends',
    async ({ first, second, ends, added }) => {
      const c = new Checkout();
      const id = c.open(addition());
      const { version } = c.request(id);
      const act = {
        approve: (): RequestStep => c.approve(id, version),
        withdraw: (): RequestStep => c.withdraw(id, version),
      };
      const hold = gate();
      const trace: string[] = [];

      const firstRun = c.queue.run(c.scope, async () => {
        trace.push(`${first} started`);
        await hold.opened;
        const step = act[first]();
        trace.push(`${first} finished`);
        return step;
      });
      const secondRun = c.queue.run(c.scope, () => {
        trace.push(`${second} started`);
        return act[second]();
      });
      await c.settle();
      expect(trace, 'the second waits for the first').toEqual([`${first} started`]);
      hold.open();
      const [winner, loser] = await Promise.all([firstRun, secondRun]);
      await c.settle();

      expect(trace).toEqual([`${first} started`, `${first} finished`, `${second} started`]);
      expect(winner.outcome).toBe('applied');
      expect(loser.outcome).toBe('rejected');
      expect(effectsOf(loser)).toEqual([]);
      expect(c.status(id)).toBe(ends);
      expect(c.emitted).toHaveLength(added);
      expect(c.writesFor(id)).toHaveLength(added);
      expect(c.activeLines(FILTER_COFFEE)).toHaveLength(added);
    },
  );
});

describe('[T09] repeated approvals and commands of an addition', () => {
  test('[T09] a double approval emits one command and adds the item once', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    const { version } = c.request(id);
    const command = c.approvedButHeld(id);

    c.expectApprovalRefused(id, version);
    c.expectApprovalRefused(id);
    c.perform(command);
    await c.settle();
    c.expectApprovalRefused(id, version);

    expect(c.emitted).toEqual([command]);
    expect(c.line(FILTER_COFFEE).quantity).toBe(1);
    await c.expectWrittenOnce(id, command);
  });

  test('[T09] a replayed command ID changes nothing, neither while the line is there nor after the cashier removed it', async () => {
    const c = new Checkout();
    const id = c.open(addition());
    const command = c.approved(id);
    await c.settle();
    const first = must(c.executor.recorded(command.commandId), 'the recorded result');

    expect(await c.executor.execute(command)).toEqual(first);
    expect(c.line(FILTER_COFFEE).quantity).toBe(1);

    await c.setByHand(FILTER_COFFEE, 0);
    const bill = deepCopy(c.basket);
    expect(await c.executor.execute(command)).toEqual(first);

    expect(c.basket).toEqual(bill);
    expect(c.activeLines(FILTER_COFFEE)).toEqual([]);
    expect(c.status(id)).toBe('VERIFIED');
    expect(c.appliedAdditions()).toEqual([command.commandId]);
  });

  test('[T09] an AddItem that reaches the register a second time is refused by its guard and never adds to the line', async () => {
    const c = new Checkout();
    const command = c.approved(c.open(addition(2)));
    await c.settle();
    const again: RegisterCommand = { ...command, commandId: c.bench.ids.commandId() };

    for (const repeat of [command, again]) {
      expect(c.bench.refused(repeat, 'The repeated addition')).toBe('itemOnBill');
    }
    expect(c.line(FILTER_COFFEE).quantity).toBe(2);
  });
});

describe('[T09] an item that is on the bill is no addition', () => {
  test.each([1, 2, 5])(
    '[T09] an addition of %d is refused as a draft when the item has an active line',
    (quantity) => {
      const c = new Checkout();
      const { book } = c;

      const step = c.draft(addition(quantity, TEA));

      expect(reasonOf(step)).toBe('itemOnBill');
      expectNoChange(step, book, 'The draft');
      expect(c.book.draft).toBeNull();
    },
  );

  test.each([1, 2])(
    '[T09] an item that came on the bill, %d of it, between the readback and the yes is not asked for: nothing is sent',
    async (scans) => {
      const c = new Checkout();
      expectApplied(c.draft(addition()), 'The draft');
      await scanTimes(c, scans);
      const mark = c.mark();

      const step = c.submit();

      expect(reasonOf(step)).toBe('targetChanged');
      expect(c.book.open).toBeNull();
      expect(c.book.closed).toEqual([]);
      const effects = c.effectsSince(mark);
      expect(cardsIn(effects)).toEqual([]);
      expect(commandsIn(effects)).toEqual([]);
      await c.advanceBy(130_000);
      expect(c.line(FILTER_COFFEE).quantity).toBe(scans);
    },
  );

  test.each([0, 100, -1, 1.5, Number.NaN])(
    '[T09] an addition of %d is refused: a quantity is a whole number from 1 to 99',
    (quantity) => {
      const c = new Checkout();
      const { book } = c;
      const step = c.draft(addition(quantity));
      expect(reasonOf(step)).toBe('quantityOutOfRange');
      expectNoChange(step, book, 'The draft');
    },
  );

  test('[T09] an item the store does not list is refused', () => {
    const c = new Checkout();
    const { book } = c;
    const step = c.draft(addition(1, 'MILK'));
    expect(reasonOf(step)).toBe('unknownItem');
    expectNoChange(step, book, 'The draft');
  });
});

describe('[T09] one open request in a basket', () => {
  const asks: readonly Ask[] = [addition(), topicAlone('bag'), topicAbout('itemQuestion')];
  const pairs = asks.flatMap((open) =>
    asks.map((next) => ({ name: `${next.name} after ${open.name}`, open, next })),
  );

  test.each(pairs)('[T09] $name: refused while the first is open', ({ open, next }) => {
    const c = new Checkout();
    const id = c.open(open);
    const { book } = c;

    const step = c.draft(next);

    expect(reasonOf(step)).toBe('requestOpen');
    expectNoChange(step, book, 'The second draft');
    expectApplied(c.decline(id), 'Decline');
    expectApplied(c.draft(next), 'The draft once the first is closed');
  });
});
