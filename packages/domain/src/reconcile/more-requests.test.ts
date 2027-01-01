/**
 * Reconciliation of the two kinds of request that are not bound to a change of one line. An
 * addition is settled only by the active line of its item, in a snapshot later than the revision
 * the request was sent at. A topic is never settled by anything the bill shows.
 */
import {
  REQUEST_TOPICS,
  type Basket,
  type Line,
  type RequestObservedItem,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { COMMAND_REJECTIONS, classifyRejection } from '../commands/index.js';
import { FILTER_COFFEE, line as activeLine, scene } from '../commands/test-support.js';
import {
  createExecutor,
  createLedger,
  createSerialQueue,
  type LedgerRecord,
} from '../executor/index.js';
import { MemoryRegister } from '../executor/test-support.js';
import {
  UNCERTAIN_AFTER_MS,
  isAddItemEntry,
  isLineTopicEntry,
  isPlainTopicEntry,
  type AddItemEntry,
  type ItemFacts,
  type RequestBook,
  type RequestEntry,
} from '../requests/index.js';
import {
  COFFEE,
  Driver,
  FACTS,
  SENT_REVISION,
  TEA,
  approvalOfAddition,
  changeLine,
  commandsOf,
  decisionOn,
  effectsOf,
  itemAbsent,
  makeLine,
  receiptOf,
  submitDraft,
} from '../requests/test-support.js';
import { isObservedItem, isObservedLine, reconcile, type Verdict } from './index.js';
import {
  OTHER_BASKET_ID,
  UNKNOWN,
  appliedAt,
  basketWith,
  copyOf,
  deepFrozen,
  rejectedFor,
  settleIn,
} from './test-support.js';

const FILTER_FACTS: ItemFacts = {
  itemName: 'Filter coffee',
  size: '200 g',
  unitPricePaise: 26_000,
};

/** A snapshot later than the revision the additions of these tests are sent at. */
const LATER = SENT_REVISION + 3;

const BEFORE_APPROVAL = ['QUEUED', 'DELIVERED', 'DISCUSS'] as const;
const APPROVED = ['APPROVED_PENDING', 'UNCERTAIN'] as const;
const OPEN = [...BEFORE_APPROVAL, ...APPROVED] as const;
type OpenStatus = (typeof OPEN)[number];

/** An active line of filter coffee, or its tombstone when the quantity is 0. */
function filterLine(quantity: number, version = 1, lineId = 'line-filter'): Line {
  return makeLine({
    lineId,
    sku: FILTER_COFFEE,
    size: '200 g',
    unitPricePaise: 26_000,
    quantity,
    version,
  });
}

interface Addition {
  readonly book: RequestBook;
  readonly entry: AddItemEntry;
}

/** Brings the open request of `driver` from QUEUED to `status` by the reducer's own actions. */
function bring(driver: Driver, status: OpenStatus): void {
  if (status === 'DELIVERED') driver.apply(receiptOf(driver));
  if (status === 'DISCUSS') driver.apply(decisionOn(driver, 'discuss'));
  if (status === 'APPROVED_PENDING' || status === 'UNCERTAIN') {
    driver.apply(approvalOfAddition(driver));
  }
  if (status === 'UNCERTAIN') driver.advance(UNCERTAIN_AFTER_MS);
  expect(driver.openEntry.request.status).toBe(status);
}

/** A request to add `quantity` of filter coffee, sent at `SENT_REVISION`, brought to `status`. */
function additionAt(status: OpenStatus, quantity = 2): Addition {
  const driver = new Driver();
  driver.apply({
    type: 'draft',
    item: itemAbsent(),
    proposal: { kind: 'addItem', sku: FILTER_COFFEE, variant: 'std', quantity },
    facts: FILTER_FACTS,
    basketState: 'SCANNING',
  });
  driver.apply(submitDraft(driver));
  bring(driver, status);
  const entry = driver.openEntry;
  if (!isAddItemEntry(entry)) throw new Error('the open request is not an addition');
  expect(entry.request.sentAtRevision).toBe(SENT_REVISION);
  return { book: driver.book, entry };
}

/** The request's basket at `revision` with the coffee line and these lines of filter coffee. */
function bill(entry: RequestEntry, filter: readonly Line[], revision = LATER): Basket {
  return basketWith(entry, [COFFEE, ...filter], { revision });
}

/** What reconcile reports of an item whose active line is `line`, or of one with none. */
function shown(snapshot: Basket, line: Line | null): RequestObservedItem {
  return {
    revision: snapshot.revision,
    activeLine:
      line === null
        ? null
        : {
            lineId: line.lineId,
            lineVersion: line.version,
            quantity: line.quantity,
            discountPaise: line.discountPaise,
          },
  };
}

function judge(
  entry: RequestEntry,
  snapshot: Basket,
  command: LedgerRecord | null = null,
): Verdict {
  return reconcile({ entry, snapshot, command, sourceHealth: 'live' });
}

/** The status the requests reducer gives the open request of `book` for this settlement. */
function settled(book: RequestBook, verdict: Verdict): string {
  if (verdict.verdict === 'pending') return `pending: ${verdict.reason}`;
  const step = settleIn(book, verdict);
  if (step.outcome !== 'applied') return `refused: ${step.outcome}`;
  expect(commandsOf(effectsOf(step))).toEqual([]);
  expect(step.state.open).toBeNull();
  return step.state.closed.at(-1)?.request.status ?? 'no request';
}

describe('an addition before approval', () => {
  it('[T09] with no active line of the item nothing settles, after unrelated changes and a removal of the same item too, and the ledger record is not read', () => {
    for (const status of BEFORE_APPROVAL) {
      const { entry } = additionAt(status);
      const snapshots = [
        bill(entry, []),
        basketWith(entry, [changeLine(COFFEE, 3), TEA], { revision: LATER }),
        // A removed line of the item is not an active line.
        bill(entry, [filterLine(0, 2)]),
      ];
      for (const snapshot of snapshots) {
        for (const record of [null, appliedAt(LATER), rejectedFor('itemOnBill'), UNKNOWN]) {
          expect(judge(entry, snapshot, record)).toEqual({
            verdict: 'pending',
            reason: 'unchanged',
          });
        }
      }
    }
  });

  it('[T08] an active line with exactly the quantity asked for verifies it with origin MANUAL, reporting the item as the snapshot shows it', () => {
    for (const status of BEFORE_APPROVAL) {
      const { book, entry } = additionAt(status, 2);
      // Scanned twice by the cashier, or scanned three times and set back to two.
      for (const line of [filterLine(2, 2), filterLine(2, 4)]) {
        const snapshot = bill(entry, [line]);
        const verdict = judge(entry, snapshot);
        expect(verdict).toEqual({
          verdict: 'verified',
          origin: 'MANUAL',
          observed: shown(snapshot, line),
        });
        expect(settled(book, verdict)).toBe('VERIFIED');
      }
    }
  });

  it('[T09] an active line with any other quantity makes it stale, below the quantity asked for as well as above', () => {
    for (const status of BEFORE_APPROVAL) {
      const { book, entry } = additionAt(status, 2);
      for (const quantity of [1, 3, 99]) {
        const line = filterLine(quantity, quantity);
        const snapshot = bill(entry, [line]);
        const verdict = judge(entry, snapshot);
        expect(verdict).toEqual({ verdict: 'stale', observed: shown(snapshot, line) });
        expect(settled(book, verdict)).toBe('STALE');
      }
    }
  });

  it('[T08] a snapshot that is not later than the revision the request was sent at settles nothing, whatever it shows', () => {
    for (const status of BEFORE_APPROVAL) {
      const { entry } = additionAt(status, 2);
      for (const lines of [[], [filterLine(2)], [filterLine(1)]]) {
        expect(judge(entry, bill(entry, lines, SENT_REVISION))).toEqual({
          verdict: 'pending',
          reason: 'unchanged',
        });
        // An older snapshot can show a line from before a removal: it never counts.
        for (const revision of [SENT_REVISION - 1, 0]) {
          expect(judge(entry, bill(entry, lines, revision))).toEqual({
            verdict: 'pending',
            reason: 'snapshotBehind',
          });
        }
      }
      expect(judge(entry, bill(entry, [filterLine(2)], SENT_REVISION + 1)).verdict).toBe(
        'verified',
      );
    }
  });
});

describe('an addition after approval, by the ledger record of its command', () => {
  it('[T08] with no recorded result nothing settles, even when the snapshot already shows the quantity asked for', () => {
    for (const status of APPROVED) {
      const { entry } = additionAt(status, 2);
      for (const lines of [[], [filterLine(2)], [filterLine(1)]]) {
        expect(judge(entry, bill(entry, lines), null)).toEqual({
          verdict: 'pending',
          reason: 'awaitingResult',
        });
      }
    }
  });

  it('[T08] an applied write is verified (COMMAND) only once the snapshot reaches the revision the write produced and shows exactly the quantity asked for', () => {
    for (const status of APPROVED) {
      const { book, entry } = additionAt(status, 2);
      const line = filterLine(2);
      for (const revision of [SENT_REVISION, SENT_REVISION + 1, LATER - 1]) {
        expect(judge(entry, bill(entry, [line], revision), appliedAt(LATER))).toEqual({
          verdict: 'pending',
          reason: 'snapshotBehind',
        });
      }
      for (const revision of [LATER, LATER + 4]) {
        const snapshot = bill(entry, [line], revision);
        const verdict = judge(entry, snapshot, appliedAt(LATER));
        expect(verdict).toEqual({
          verdict: 'verified',
          origin: 'COMMAND',
          observed: shown(snapshot, line),
        });
        expect(settled(book, verdict)).toBe('VERIFIED');
      }
    }
  });

  it('[T09] an applied write whose line shows another quantity, or was removed again, is stale, so the request never stays open', () => {
    for (const status of APPROVED) {
      const { book, entry } = additionAt(status, 2);
      const cases: readonly (readonly [readonly Line[], Line | null])[] = [
        [[filterLine(3, 2)], filterLine(3, 2)],
        [[filterLine(1, 2)], filterLine(1, 2)],
        // Removed again by the cashier: the tombstone is not an active line.
        [[filterLine(0, 2)], null],
        [[], null],
      ];
      for (const [lines, active] of cases) {
        const snapshot = bill(entry, lines, LATER + 1);
        const verdict = judge(entry, snapshot, appliedAt(LATER));
        expect(verdict).toEqual({ verdict: 'stale', observed: shown(snapshot, active) });
        expect(settled(book, verdict)).toBe('STALE');
      }
    }
  });

  it('[T09] a write rejected because the item was on the bill is verified (MANUAL) when the active line shows exactly the quantity asked for, and stale otherwise', () => {
    for (const status of APPROVED) {
      const { book, entry } = additionAt(status, 2);
      const exact = filterLine(2, 2);
      const snapshot = bill(entry, [exact]);
      const verdict = judge(entry, snapshot, rejectedFor('itemOnBill'));
      expect(verdict).toEqual({
        verdict: 'verified',
        origin: 'MANUAL',
        observed: shown(snapshot, exact),
      });
      expect(settled(book, verdict)).toBe('VERIFIED');

      const cases: readonly (readonly [readonly Line[], Line | null])[] = [
        [[filterLine(1)], filterLine(1)],
        [[filterLine(3, 3)], filterLine(3, 3)],
        // On the bill when the write ran, removed since.
        [[filterLine(0, 2)], null],
      ];
      for (const [lines, active] of cases) {
        const other = bill(entry, lines);
        const stale = judge(entry, other, rejectedFor('itemOnBill'));
        expect(stale).toEqual({ verdict: 'stale', observed: shown(other, active) });
        expect(settled(book, stale)).toBe('STALE');
      }

      // A snapshot that is not later than the request cannot show what the write met.
      expect(judge(entry, bill(entry, [exact], SENT_REVISION), rejectedFor('itemOnBill'))).toEqual({
        verdict: 'pending',
        reason: 'snapshotBehind',
      });
    }
  });

  it('[T08] every rejection means what classifyRejection says: one that reads as a changed line is judged by the active line, anything else is FAILED with its reason', () => {
    for (const status of APPROVED) {
      const { book, entry } = additionAt(status, 2);
      const exact = bill(entry, [filterLine(2)]);
      const other = bill(entry, [filterLine(1)]);
      for (const rejection of COMMAND_REJECTIONS) {
        const meaning = classifyRejection(rejection);
        const record = rejectedFor(rejection);
        if (meaning === 'lineChanged') {
          expect(judge(entry, exact, record), rejection).toMatchObject({
            verdict: 'verified',
            origin: 'MANUAL',
          });
          expect(judge(entry, other, record).verdict, rejection).toBe('stale');
        } else {
          for (const snapshot of [exact, other, bill(entry, [])]) {
            const verdict = judge(entry, snapshot, record);
            expect(verdict, rejection).toEqual({ verdict: 'failed', reason: meaning });
            expect(settled(book, verdict)).toBe('FAILED');
          }
        }
      }
      expect(classifyRejection('itemOnBill')).toBe('lineChanged');
      expect(classifyRejection('unknownItem')).toBe('registerRejected');
    }
  });

  it('[T08] an unknown outcome while APPROVED_PENDING is unconfirmed, even when the snapshot already shows the quantity asked for', () => {
    const { entry } = additionAt('APPROVED_PENDING', 2);
    for (const lines of [[filterLine(2)], [filterLine(1)], []]) {
      expect(judge(entry, bill(entry, lines), UNKNOWN)).toEqual({
        verdict: 'pending',
        reason: 'unconfirmed',
      });
    }
  });

  it('[T08] an unknown outcome while UNCERTAIN is verified (COMMAND) by a later snapshot that shows exactly the quantity asked for, and otherwise stays unconfirmed', () => {
    const { book, entry } = additionAt('UNCERTAIN', 2);
    const line = filterLine(2);
    const snapshot = bill(entry, [line]);
    const verdict = judge(entry, snapshot, UNKNOWN);
    expect(verdict).toEqual({
      verdict: 'verified',
      origin: 'COMMAND',
      observed: shown(snapshot, line),
    });
    expect(settled(book, verdict)).toBe('VERIFIED');
    for (const other of [
      bill(entry, []),
      bill(entry, [filterLine(1)]),
      bill(entry, [filterLine(3, 2)]),
      bill(entry, [line], SENT_REVISION),
      bill(entry, [line], SENT_REVISION - 1),
    ]) {
      expect(judge(entry, other, UNKNOWN)).toEqual({ verdict: 'pending', reason: 'unconfirmed' });
    }
  });
});

describe('the evidence of an addition', () => {
  it('[T08] only an active line of the same item counts: another item with that quantity, or a removed line, never verifies it', () => {
    for (const status of OPEN) {
      const { entry } = additionAt(status, 2);
      const record =
        status === 'QUEUED' || status === 'DELIVERED' || status === 'DISCUSS'
          ? null
          : appliedAt(LATER);
      // Instant coffee shows two; filter coffee is not on the bill.
      const others = basketWith(entry, [COFFEE, changeLine(TEA, 2)], { revision: LATER });
      expect(judge(entry, others, record).verdict).not.toBe('verified');
      const removed = bill(entry, [filterLine(0, 3)]);
      expect(judge(entry, removed, record).verdict).not.toBe('verified');
    }
  });

  it('[T08] after a removal of the item the new active line is the evidence, and the removed line is never reported', () => {
    const { book, entry } = additionAt('QUEUED', 2);
    const tombstone = filterLine(0, 2, 'line-filter-old');
    const fresh = filterLine(2, 1, 'line-filter-new');
    const snapshot = bill(entry, [tombstone, fresh]);
    const verdict = judge(entry, snapshot);
    expect(verdict).toEqual({
      verdict: 'verified',
      origin: 'MANUAL',
      observed: shown(snapshot, fresh),
    });
    expect(settled(book, verdict)).toBe('VERIFIED');
  });

  it('[T08] a request that is not open gets no verdict, whatever the snapshot and the record say', () => {
    for (const close of ['decline', 'withdraw'] as const) {
      const driver = new Driver();
      driver.apply({
        type: 'draft',
        item: itemAbsent(),
        proposal: { kind: 'addItem', sku: FILTER_COFFEE, variant: 'std', quantity: 2 },
        facts: FILTER_FACTS,
        basketState: 'SCANNING',
      });
      driver.apply(submitDraft(driver));
      driver.apply(decisionOn(driver, close));
      const entry = driver.requestEntry;
      for (const record of [null, appliedAt(LATER), rejectedFor('itemOnBill'), UNKNOWN]) {
        expect(judge(entry, bill(entry, [filterLine(2)]), record)).toEqual({
          verdict: 'pending',
          reason: 'notOpen',
        });
      }
    }
  });

  it('[T08] a snapshot of another basket or generation, or from a stale source, settles nothing, in that order', () => {
    for (const status of OPEN) {
      const { entry } = additionAt(status, 2);
      const record = appliedAt(LATER);
      const line = filterLine(2);
      const elsewhere = basketWith(entry, [COFFEE, line], {
        basketId: OTHER_BASKET_ID,
        revision: LATER,
        sourceHealth: 'stale',
      });
      const nextGeneration = basketWith(entry, [COFFEE, line], {
        generation: entry.request.generation + 1,
        revision: LATER,
      });
      for (const snapshot of [elsewhere, nextGeneration]) {
        expect(judge(entry, snapshot, record)).toEqual({
          verdict: 'pending',
          reason: 'otherBasket',
        });
      }
      const staleBasket = basketWith(entry, [COFFEE, line], {
        revision: LATER,
        sourceHealth: 'stale',
      });
      expect(judge(entry, staleBasket, record)).toEqual({
        verdict: 'pending',
        reason: 'sourceStale',
      });
      expect(
        reconcile({
          entry,
          snapshot: bill(entry, [line]),
          command: record,
          sourceHealth: 'stale',
        }),
      ).toEqual({ verdict: 'pending', reason: 'sourceStale' });
    }
  });

  it('[T08] a READY or CLOSED basket of the generation settles an addition as any other does', () => {
    for (const state of ['READY', 'CLOSED'] as const) {
      const { book, entry } = additionAt('APPROVED_PENDING', 2);
      const line = filterLine(2);
      const snapshot = basketWith(entry, [COFFEE, line], { revision: LATER, state });
      const verdict = judge(entry, snapshot, appliedAt(LATER));
      expect(verdict).toMatchObject({ verdict: 'verified', origin: 'COMMAND' });
      expect(settled(book, verdict)).toBe('VERIFIED');
    }
  });

  it('[T08] reconcile changes none of its inputs, and its verdict is a new frozen record that tells an item from a line', () => {
    const { entry } = additionAt('APPROVED_PENDING', 2);
    const snapshot = deepFrozen(copyOf(bill(entry, [filterLine(2)])));
    const record = deepFrozen(appliedAt(LATER));
    const before = JSON.stringify([entry, snapshot, record]);
    const verdict = judge(entry, snapshot, record);
    expect(JSON.stringify([entry, snapshot, record])).toBe(before);
    expect(judge(entry, snapshot, record)).toEqual(verdict);
    expect(Object.isFrozen(verdict)).toBe(true);
    if (verdict.verdict !== 'verified') throw new Error('the addition was not verified');
    expect(Object.keys(verdict).sort()).toEqual(['observed', 'origin', 'verdict']);
    expect(isObservedItem(verdict.observed)).toBe(true);
    expect(isObservedLine(verdict.observed)).toBe(false);
    if (!isObservedItem(verdict.observed)) throw new Error('not an item');
    expect(Object.isFrozen(verdict.observed)).toBe(true);
    expect(Object.isFrozen(verdict.observed.activeLine)).toBe(true);
    expect(Object.keys(verdict.observed).sort()).toEqual(['activeLine', 'revision']);
    expect(Object.keys(verdict.observed.activeLine ?? {}).sort()).toEqual([
      'discountPaise',
      'lineId',
      'lineVersion',
      'quantity',
    ]);
  });
});

describe('an approved addition on a register', () => {
  /** A register with the sample basket, an executor and a request to add filter coffee. */
  function checkout(quantity: number) {
    const s = scene();
    const register = new MemoryRegister(s.sample());
    const executor = createExecutor({
      port: register,
      queue: createSerialQueue(),
      ledger: createLedger(),
    });
    const driver = new Driver({ scope: { basketId: s.basketId, generation: s.generation } });
    const item = () => ({
      activeLine:
        register.basket.lines.find((each) => each.sku === FILTER_COFFEE && each.quantity > 0) ??
        null,
      revision: register.basket.revision,
    });
    driver.apply({
      type: 'draft',
      item: item(),
      proposal: { kind: 'addItem', sku: FILTER_COFFEE, variant: 'std', quantity },
      facts: FILTER_FACTS,
      basketState: register.basket.state,
    });
    driver.apply({
      type: 'submit',
      draftId: driver.draftEntry.draft.draftId,
      item: item(),
      basketState: register.basket.state,
    });
    const reconcileOpen = (): Verdict | null => {
      const entry = driver.book.open;
      if (entry === null) return null;
      const { commandId } = entry.request;
      const verdict = reconcile({
        entry,
        snapshot: register.basket,
        command: commandId === null ? null : executor.recorded(commandId),
        sourceHealth: 'live',
      });
      if (verdict.verdict !== 'pending') {
        driver.apply({ type: 'settle', requestId: entry.request.requestId, settlement: verdict });
      }
      return verdict;
    };
    return { s, register, executor, driver, item, reconcileOpen };
  }

  it('[T08] the approved command adds the item once, and the request is VERIFIED by the snapshot the write left', async () => {
    const { register, executor, driver, item, reconcileOpen } = checkout(2);
    expect(reconcileOpen()).toEqual({ verdict: 'pending', reason: 'unchanged' });
    const effects = driver.apply(approvalOfAddition(driver, item()));
    const [command, ...others] = commandsOf(effects);
    if (command === undefined) throw new Error('the approval emitted no command');
    expect(others).toEqual([]);
    expect(command.type).toBe('AddItem');
    expect(reconcileOpen()).toEqual({ verdict: 'pending', reason: 'awaitingResult' });

    await executor.execute(command, () => reconcileOpen());
    const created = activeLine(register.basket, FILTER_COFFEE);
    expect(created).toMatchObject({ version: 1, quantity: 2, unitPricePaise: 26_000 });
    expect(driver.requestEntry.request).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: {
        revision: register.basket.revision,
        activeLine: { lineId: created.lineId, lineVersion: 1, quantity: 2, discountPaise: 0 },
      },
    });
    expect(register.writes).toEqual([command]);
  });

  it('[T09] when the cashier scans the item first, the approval is refused, no command is sent, and the snapshot alone settles the request', () => {
    for (const [asked, status] of [
      [1, 'VERIFIED'],
      [2, 'STALE'],
    ] as const) {
      const { s, register, driver, item, reconcileOpen } = checkout(asked);
      register.applyNow(s.scan(FILTER_COFFEE));
      const step = driver.run(approvalOfAddition(driver, item()));
      expect(step.outcome === 'rejected' ? step.reason : step.outcome).toBe('lineChanged');
      expect(reconcileOpen()?.verdict).toBe(status === 'VERIFIED' ? 'verified' : 'stale');
      expect(driver.requestEntry.request).toMatchObject({
        status,
        origin: status === 'VERIFIED' ? 'MANUAL' : null,
        commandId: null,
      });
      expect(register.writes).toEqual([]);
      expect(activeLine(register.basket, FILTER_COFFEE).quantity).toBe(1);
    }
  });

  it('[T09] when the cashier scans the item between the approval and the write, the write is rejected and the item is never added twice', async () => {
    for (const [asked, status] of [
      [1, 'VERIFIED'],
      [2, 'STALE'],
    ] as const) {
      const { s, register, executor, driver, item, reconcileOpen } = checkout(asked);
      const [command] = commandsOf(driver.apply(approvalOfAddition(driver, item())));
      if (command === undefined) throw new Error('the approval emitted no command');
      register.applyNow(s.scan(FILTER_COFFEE));
      // The scan is committed, but the command has no result yet: nothing settles.
      expect(reconcileOpen()).toEqual({ verdict: 'pending', reason: 'awaitingResult' });

      const record = await executor.execute(command, () => reconcileOpen());
      expect(record).toEqual({ outcome: 'rejected', rejection: 'itemOnBill' });
      expect(driver.requestEntry.request).toMatchObject({
        status,
        origin: status === 'VERIFIED' ? 'MANUAL' : null,
      });
      const lines = register.basket.lines.filter((each) => each.sku === FILTER_COFFEE);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.quantity).toBe(1);
    }
  });
});

describe('a topic', () => {
  /** A topic alone, or about the tea line, brought to `status`. */
  function topicAt(status: (typeof BEFORE_APPROVAL)[number], aboutLine: boolean): RequestEntry {
    const driver = new Driver();
    driver.apply(
      aboutLine
        ? {
            type: 'draft',
            line: TEA,
            proposal: { kind: 'topic', topic: 'itemQuestion' },
            facts: FACTS.tea,
            basketState: 'SCANNING',
          }
        : { type: 'draft', proposal: { kind: 'topic', topic: 'bag' }, basketState: 'SCANNING' },
    );
    driver.apply(submitDraft(driver));
    if (status === 'DELIVERED') driver.apply(receiptOf(driver));
    if (status === 'DISCUSS') driver.apply(decisionOn(driver, 'discuss'));
    return driver.openEntry;
  }

  it('[T08] nothing on the bill settles a topic: every open topic is pending as nothingToSettle, whatever the snapshot, the source and the ledger say', () => {
    for (const aboutLine of [false, true]) {
      for (const status of BEFORE_APPROVAL) {
        const entry = topicAt(status, aboutLine);
        expect(aboutLine ? isLineTopicEntry(entry) : isPlainTopicEntry(entry)).toBe(true);
        const snapshots = [
          basketWith(entry, [COFFEE, TEA]),
          // The line the topic is about was changed, removed, or is not in the snapshot.
          basketWith(entry, [COFFEE, changeLine(TEA, 2)]),
          basketWith(entry, [COFFEE, changeLine(TEA, 0)]),
          basketWith(entry, [COFFEE]),
          basketWith(entry, []),
          basketWith(entry, [COFFEE, TEA], { state: 'CLOSED' }),
          basketWith(entry, [COFFEE, TEA], { basketId: OTHER_BASKET_ID }),
          basketWith(entry, [COFFEE, TEA], { sourceHealth: 'stale' }),
        ];
        for (const snapshot of snapshots) {
          for (const record of [null, appliedAt(9), rejectedFor('lineChanged'), UNKNOWN]) {
            for (const sourceHealth of ['live', 'stale'] as const) {
              expect(reconcile({ entry, snapshot, command: record, sourceHealth })).toEqual({
                verdict: 'pending',
                reason: 'nothingToSettle',
              });
            }
          }
        }
      }
    }
  });

  it('[T08] each of the nine topics is nothingToSettle while open, and notOpen once the cashier marked it done', () => {
    for (const topic of REQUEST_TOPICS) {
      const driver = new Driver();
      driver.apply({ type: 'draft', proposal: { kind: 'topic', topic }, basketState: 'SCANNING' });
      driver.apply(submitDraft(driver));
      const open = driver.openEntry;
      expect(judge(open, basketWith(open, [COFFEE]))).toEqual({
        verdict: 'pending',
        reason: 'nothingToSettle',
      });
      driver.apply(decisionOn(driver, 'closeReview'));
      const done = driver.requestEntry;
      expect(done.request.status).toBe('REVIEWED_NO_CHANGE');
      expect(judge(done, basketWith(done, [COFFEE]))).toEqual({
        verdict: 'pending',
        reason: 'notOpen',
      });
    }
  });
});
