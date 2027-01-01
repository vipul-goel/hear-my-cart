/**
 * The rules of reconciliation one at a time: the evidence checks and their order, the verdicts
 * before and after approval, no settlement without the bound line at a later version, what each
 * request kind asks of its line, and purity. Every settlement is handed to the requests reducer's
 * `settle` for the same request, which must accept it.
 */
import {
  FAILED_REASONS,
  FailedReasonSchema,
  RequestObservedLineSchema,
  RequestSchema,
  VerifiedOriginSchema,
  type BasketState,
  type FailedReason,
  type Line,
  type RequestObservedLine,
  type RequestStatus,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { COMMAND_REJECTIONS, classifyRejection, type CommandRejection } from '../commands/index.js';
import type { LedgerRecord } from '../executor/index.js';
import { meetsRequest } from '../requests/index.js';
import {
  BREAD,
  COFFEE,
  FACTS,
  RICE,
  RICE_OFFER_PAISE,
  SUBJECTS,
  TEA,
  changeLine,
  makeLine,
  type Subject,
} from '../requests/test-support.js';
import { reconcile, type PendingReason, type ReconcileInput, type Verdict } from './index.js';
import {
  OTHER_BASKET_ID,
  REVISION,
  UNKNOWN,
  appliedAt,
  basketWith,
  copyOf,
  deepFrozen,
  lineAt,
  rejectedFor,
  requestAt,
  settleIn,
  subjectAt,
  type AtStatus,
  type SnapshotOptions,
} from './test-support.js';

const BEFORE_APPROVAL = ['QUEUED', 'DELIVERED', 'DISCUSS'] as const satisfies RequestStatus[];
const AFTER_APPROVAL = ['APPROVED_PENDING', 'UNCERTAIN'] as const satisfies RequestStatus[];
const OPEN_STATUSES: readonly RequestStatus[] = [...BEFORE_APPROVAL, ...AFTER_APPROVAL];

/** What each rejection means for an approved request, as the commands contract states it. */
const MEANING: Readonly<Record<CommandRejection, 'lineChanged' | FailedReason>> = {
  staleGeneration: 'basketClosed',
  basketClosed: 'basketClosed',
  notAtRevisionZero: 'registerRejected',
  emptySample: 'registerRejected',
  unknownItem: 'registerRejected',
  itemOnBill: 'lineChanged',
  lineNotFound: 'registerRejected',
  lineChanged: 'lineChanged',
  lineRemoved: 'lineChanged',
  quantityOutOfRange: 'quantityOutOfRange',
  noChange: 'registerRejected',
  offerNotApplicable: 'offerNotApplicable',
  amountUnsafe: 'registerRejected',
};

const LINE_CHANGES = COMMAND_REJECTIONS.filter((rejection) => MEANING[rejection] === 'lineChanged');

/** Every kind of ledger record: none, applied at several revisions, unknown, every rejection. */
const RECORDS: readonly (LedgerRecord | null)[] = [
  null,
  appliedAt(1),
  appliedAt(REVISION),
  appliedAt(REVISION + 5),
  UNKNOWN,
  ...COMMAND_REJECTIONS.map(rejectedFor),
];

const ALL_SUBJECTS: readonly Subject[] = Object.values(SUBJECTS);
/** The subjects a cashier can approve: a quantity, a removal, a discount review with an offer. */
const APPROVABLE: readonly Subject[] = [
  SUBJECTS.setQuantity,
  SUBJECTS.remove,
  SUBJECTS.discountReview,
];

/** The open statuses a request for `subject` can be in: only an approvable one gets approved. */
function openStatusesOf(subject: Subject): readonly RequestStatus[] {
  return APPROVABLE.includes(subject) ? OPEN_STATUSES : BEFORE_APPROVAL;
}

/** The bound line after a change that meets the request; every approvable subject has one. */
function meetingOf(subject: Subject): Line {
  if (subject.meeting === null) throw new Error(`nothing meets a ${subject.name} request`);
  return subject.meeting;
}

const SAMPLE_LINES: readonly Line[] = [COFFEE, RICE, BREAD, TEA];

/** The rest of the demo basket: every sample line of another item. */
function restOf(line: Line): Line[] {
  return SAMPLE_LINES.filter((other) => other.sku !== line.sku);
}

/** Reconciles the request against a committed basket holding `lines`, the source live by default. */
function judge(
  at: AtStatus,
  lines: readonly Line[],
  command: LedgerRecord | null = null,
  options: SnapshotOptions = {},
): Verdict {
  return reconcile({
    entry: at.entry,
    snapshot: basketWith(at.entry, lines, options),
    command,
    sourceHealth: options.sourceState ?? 'live',
  });
}

function observedAt(line: Line, revision: number = REVISION): RequestObservedLine {
  return {
    revision,
    lineVersion: line.version,
    quantity: line.quantity,
    discountPaise: line.discountPaise,
  };
}

function pendingFor(reason: PendingReason): Verdict {
  return { verdict: 'pending', reason };
}

function verifiedBy(origin: VerifiedOrigin, line: Line, revision: number = REVISION): Verdict {
  return { verdict: 'verified', origin, observed: observedAt(line, revision) };
}

function staleAt(line: Line, revision: number = REVISION): Verdict {
  return { verdict: 'stale', observed: observedAt(line, revision) };
}

function failedFor(reason: FailedReason): Verdict {
  return { verdict: 'failed', reason };
}

/**
 * The requests reducer's `settle` accepts `verdict` for the same request and records it: VERIFIED
 * with its origin and observed line, STALE with its observed line, or FAILED with its reason.
 */
function expectSettles(at: AtStatus, verdict: Verdict): void {
  if (verdict.verdict === 'pending') throw new Error('a pending verdict settles nothing');
  const step = settleIn(at.book, verdict);
  expect(step.outcome).toBe('applied');
  const settled = step.state.closed.at(-1)?.request;
  expect(settled?.requestId).toBe(at.entry.request.requestId);
  expect(RequestSchema.safeParse(settled).error).toBeUndefined();
  switch (verdict.verdict) {
    case 'verified':
      expect(settled).toMatchObject({
        status: 'VERIFIED',
        origin: verdict.origin,
        observed: verdict.observed,
      });
      break;
    case 'stale':
      expect(settled).toMatchObject({ status: 'STALE', origin: null, observed: verdict.observed });
      break;
    case 'failed':
      expect(settled).toMatchObject({ status: 'FAILED', failedReason: verdict.reason });
      break;
  }
}

describe('evidence first', () => {
  it('[T08] a request that is not open gets no verdict, whatever the snapshot and the record say', () => {
    const closed: readonly (readonly [Subject, RequestStatus])[] = [
      [SUBJECTS.setQuantity, 'VERIFIED'],
      [SUBJECTS.setQuantity, 'STALE'],
      [SUBJECTS.setQuantity, 'FAILED'],
      [SUBJECTS.setQuantity, 'DECLINED'],
      [SUBJECTS.setQuantity, 'WITHDRAWN'],
      [SUBJECTS.setQuantity, 'EXPIRED'],
      [SUBJECTS.priceReview, 'REVIEWED_NO_CHANGE'],
      [SUBJECTS.remove, 'VERIFIED'],
      [SUBJECTS.discountReview, 'FAILED'],
    ];
    for (const [subject, status] of closed) {
      const at = requestAt(subject, status);
      expect(at.entry.request.status).toBe(status);
      for (const line of [
        subject.line,
        subject.meeting ?? subject.conflicting,
        subject.conflicting,
      ]) {
        for (const command of RECORDS) {
          expect(judge(at, [line, ...restOf(line)], command)).toEqual(pendingFor('notOpen'));
        }
      }
    }
  });

  it('[T08] a snapshot of another basket or generation settles nothing', () => {
    for (const subject of ALL_SUBJECTS) {
      for (const status of openStatusesOf(subject)) {
        const at = requestAt(subject, status);
        const { generation } = at.entry.request;
        const elsewhere: readonly SnapshotOptions[] = [
          { basketId: OTHER_BASKET_ID },
          { generation: generation + 1 },
          { generation: generation - 1 },
        ];
        for (const options of elsewhere) {
          for (const line of [subject.meeting ?? subject.conflicting, subject.conflicting]) {
            for (const command of RECORDS) {
              expect(judge(at, [line], command, options)).toEqual(pendingFor('otherBasket'));
            }
          }
        }
      }
    }
  });

  it('[T08] a snapshot from a stale source settles nothing, even when the bound line meets the request', () => {
    for (const subject of ALL_SUBJECTS) {
      for (const status of openStatusesOf(subject)) {
        const at = requestAt(subject, status);
        for (const line of [subject.meeting ?? subject.conflicting, subject.conflicting]) {
          for (const command of RECORDS) {
            expect(judge(at, [line, ...restOf(line)], command, { sourceHealth: 'stale' })).toEqual(
              pendingFor('sourceStale'),
            );
          }
        }
      }
    }
  });

  it('[T08] a stale source given with the snapshot settles nothing, even when the snapshot itself says live and the bound line meets the request', () => {
    for (const subject of ALL_SUBJECTS) {
      for (const status of openStatusesOf(subject)) {
        const at = requestAt(subject, status);
        for (const line of [subject.meeting ?? subject.conflicting, subject.conflicting]) {
          for (const command of RECORDS) {
            for (const sourceHealth of ['live', 'stale'] as const) {
              const options: SnapshotOptions = { sourceHealth, sourceState: 'stale' };
              expect(judge(at, [line, ...restOf(line)], command, options)).toEqual(
                pendingFor('sourceStale'),
              );
            }
          }
        }
      }
    }
  });

  it('[T08] an approved write whose snapshot says live and meets the request is not verified while the source is stale, so settle has nothing to apply', () => {
    for (const subject of APPROVABLE) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        const meeting = meetingOf(subject);
        const snapshot = basketWith(at.entry, [meeting, ...restOf(meeting)]);
        expect(snapshot.sourceHealth).toBe('live');
        for (const command of [appliedAt(REVISION), rejectedFor('lineChanged'), UNKNOWN]) {
          expect(reconcile({ entry: at.entry, snapshot, command, sourceHealth: 'stale' })).toEqual(
            pendingFor('sourceStale'),
          );
        }
        // A caller that leaves the source health out, or gives something else, gets no verdict.
        const command = appliedAt(REVISION);
        const forgotten = { entry: at.entry, snapshot, command } as unknown as ReconcileInput;
        expect(reconcile(forgotten)).toEqual(pendingFor('sourceStale'));
        const unknown = { ...forgotten, sourceHealth: 'unknown' } as unknown as ReconcileInput;
        expect(reconcile(unknown)).toEqual(pendingFor('sourceStale'));
        // With the source live, the same snapshot and record verify the request.
        const verdict = reconcile({ entry: at.entry, snapshot, command, sourceHealth: 'live' });
        expect(verdict).toEqual(verifiedBy('COMMAND', meeting));
        expectSettles(at, verdict);
      }
    }
  });

  it('[T09] without the bound line there is no verdict, even when another line of the same item meets the request', () => {
    const again = makeLine({
      lineId: 'line-coffee-again',
      sku: COFFEE.sku,
      size: COFFEE.size,
      unitPricePaise: COFFEE.unitPricePaise,
      quantity: 1,
    });
    for (const status of OPEN_STATUSES) {
      const at = requestAt(SUBJECTS.setQuantity, status);
      expect(meetsRequest(at.entry, observedAt(again))).toBe(true);
      for (const command of RECORDS) {
        expect(judge(at, [again, ...restOf(again)], command)).toEqual(pendingFor('lineMissing'));
      }
    }
    const removal = requestAt(SUBJECTS.remove, 'QUEUED');
    expect(judge(removal, restOf(BREAD))).toEqual(pendingFor('lineMissing'));
  });

  it('[T08] the evidence checks run in order, and the first that fails names the reason', () => {
    const open = requestAt(SUBJECTS.setQuantity, 'APPROVED_PENDING');
    const closed = requestAt(SUBJECTS.setQuantity, 'VERIFIED');
    const meeting = meetingOf(SUBJECTS.setQuantity);
    const record = appliedAt(REVISION);
    const noBoundLine = restOf(COFFEE);
    const everythingWrong: SnapshotOptions = { basketId: OTHER_BASKET_ID, sourceHealth: 'stale' };

    expect(judge(closed, noBoundLine, record, everythingWrong)).toEqual(pendingFor('notOpen'));
    expect(judge(open, noBoundLine, record, everythingWrong)).toEqual(pendingFor('otherBasket'));
    expect(judge(open, noBoundLine, record, { generation: 2, sourceHealth: 'stale' })).toEqual(
      pendingFor('otherBasket'),
    );
    expect(judge(open, noBoundLine, record, { generation: 2, sourceState: 'stale' })).toEqual(
      pendingFor('otherBasket'),
    );
    expect(judge(open, noBoundLine, record, { sourceHealth: 'stale' })).toEqual(
      pendingFor('sourceStale'),
    );
    expect(judge(open, noBoundLine, record, { sourceState: 'stale' })).toEqual(
      pendingFor('sourceStale'),
    );
    expect(judge(open, noBoundLine, record)).toEqual(pendingFor('lineMissing'));
    expect(judge(open, [meeting, ...noBoundLine], record)).toEqual(verifiedBy('COMMAND', meeting));
  });
});

describe('before approval', () => {
  it('[T09] the bound line at its expected version is unchanged, after unrelated scans too, and the ledger record is not read', () => {
    for (const subject of ALL_SUBJECTS) {
      for (const status of BEFORE_APPROVAL) {
        const at = requestAt(subject, status);
        const [first, ...others] = restOf(subject.line);
        if (first === undefined) throw new Error('the demo basket has other items');
        const scannedAgain = changeLine(first, first.quantity + 1);
        for (const command of RECORDS) {
          expect(judge(at, [subject.line, first, ...others], command)).toEqual(
            pendingFor('unchanged'),
          );
          expect(
            judge(at, [scannedAgain, subject.line, ...others], command, { revision: REVISION + 1 }),
          ).toEqual(pendingFor('unchanged'));
        }
      }
    }
  });

  it('[T09] a manual change that meets the request verifies it with origin MANUAL, reporting the bound line as the snapshot shows it', () => {
    for (const subject of APPROVABLE) {
      for (const status of BEFORE_APPROVAL) {
        const at = requestAt(subject, status);
        const meeting = meetingOf(subject);
        const expected = verifiedBy('MANUAL', meeting);
        for (const command of RECORDS) {
          expect(judge(at, [meeting, ...restOf(meeting)], command)).toEqual(expected);
        }
        expectSettles(at, expected);
      }
    }
  });

  it('[T09] a manual change that does not meet the request makes it stale', () => {
    for (const subject of ALL_SUBJECTS) {
      for (const status of BEFORE_APPROVAL) {
        const at = requestAt(subject, status);
        const { conflicting } = subject;
        expect(meetsRequest(at.entry, observedAt(conflicting))).toBe(false);
        const expected = staleAt(conflicting);
        for (const command of RECORDS) {
          expect(judge(at, [conflicting, ...restOf(conflicting)], command)).toEqual(expected);
        }
        expectSettles(at, expected);
      }
    }
  });
});

describe('after approval, by the ledger record of the approved command', () => {
  it('[T08] with no recorded result nothing settles, even when the snapshot already meets the request', () => {
    for (const subject of APPROVABLE) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        for (const line of [subject.line, meetingOf(subject), subject.conflicting]) {
          expect(judge(at, [line, ...restOf(line)], null)).toEqual(pendingFor('awaitingResult'));
        }
      }
    }
  });

  it('[T08] an applied write is verified (COMMAND) only once the snapshot reaches the revision the write produced', () => {
    for (const subject of APPROVABLE) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        const meeting = meetingOf(subject);
        const rest = restOf(meeting);
        const record = appliedAt(12);
        for (const revision of [0, 5, 11]) {
          expect(judge(at, [meeting, ...rest], record, { revision })).toEqual(
            pendingFor('snapshotBehind'),
          );
        }
        for (const revision of [12, 13, 40]) {
          const verdict = judge(at, [meeting, ...rest], record, { revision });
          expect(verdict).toEqual(verifiedBy('COMMAND', meeting, revision));
          expectSettles(at, verdict);
        }
      }
    }
  });

  it('[T08] an applied write whose snapshot shows the bound line changed to something else is stale', () => {
    for (const subject of APPROVABLE) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        const { conflicting } = subject;
        const verdict = judge(at, [conflicting, ...restOf(conflicting)], appliedAt(REVISION));
        expect(verdict).toEqual(staleAt(conflicting));
        expectSettles(at, verdict);
      }
    }
  });

  it('[T09] a write rejected because the line changed is verified (MANUAL) when the bound line meets the request, and stale otherwise', () => {
    expect(LINE_CHANGES).toEqual(['itemOnBill', 'lineChanged', 'lineRemoved']);
    for (const subject of APPROVABLE) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        const meeting = meetingOf(subject);
        const { conflicting } = subject;
        for (const rejection of LINE_CHANGES) {
          const fixed = judge(at, [meeting, ...restOf(meeting)], rejectedFor(rejection));
          expect(fixed).toEqual(verifiedBy('MANUAL', meeting));
          expectSettles(at, fixed);
          const changed = judge(at, [conflicting, ...restOf(conflicting)], rejectedFor(rejection));
          expect(changed).toEqual(staleAt(conflicting));
          expectSettles(at, changed);
        }
      }
    }
  });

  it('[T08] every rejection means what classifyRejection says: a line change is judged by the line, anything else is FAILED with its reason', () => {
    for (const rejection of COMMAND_REJECTIONS) {
      expect(classifyRejection(rejection)).toBe(MEANING[rejection]);
    }
    const reasonsSeen = new Set<FailedReason>();
    for (const subject of APPROVABLE) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        const meeting = meetingOf(subject);
        const { conflicting } = subject;
        for (const rejection of COMMAND_REJECTIONS) {
          const meaning = MEANING[rejection];
          const record = rejectedFor(rejection);
          const verdicts = [subject.line, meeting, conflicting].map((line) =>
            judge(at, [line, ...restOf(line)], record),
          );
          if (meaning === 'lineChanged') {
            expect(verdicts).toEqual([
              pendingFor('snapshotBehind'),
              verifiedBy('MANUAL', meeting),
              staleAt(conflicting),
            ]);
          } else {
            reasonsSeen.add(meaning);
            expect(verdicts).toEqual([failedFor(meaning), failedFor(meaning), failedFor(meaning)]);
            expectSettles(at, failedFor(meaning));
          }
        }
      }
    }
    expect([...reasonsSeen].sort()).toEqual([...FAILED_REASONS].sort());
  });

  it('[T08] an unknown outcome while APPROVED_PENDING is unconfirmed, even when the snapshot already meets the request', () => {
    for (const subject of APPROVABLE) {
      const at = requestAt(subject, 'APPROVED_PENDING');
      for (const line of [subject.line, meetingOf(subject), subject.conflicting]) {
        for (const revision of [1, REVISION, 50]) {
          expect(judge(at, [line, ...restOf(line)], UNKNOWN, { revision })).toEqual(
            pendingFor('unconfirmed'),
          );
        }
      }
    }
  });

  it('[T08] an unknown outcome while UNCERTAIN is verified (COMMAND) by a fresh snapshot that meets the request, and otherwise stays unconfirmed', () => {
    for (const subject of APPROVABLE) {
      const at = requestAt(subject, 'UNCERTAIN');
      const meeting = meetingOf(subject);
      const verdict = judge(at, [meeting, ...restOf(meeting)], UNKNOWN);
      expect(verdict).toEqual(verifiedBy('COMMAND', meeting));
      expectSettles(at, verdict);
      for (const line of [subject.line, subject.conflicting]) {
        expect(judge(at, [line, ...restOf(line)], UNKNOWN)).toEqual(pendingFor('unconfirmed'));
      }
    }
  });
});

describe("a READY or CLOSED basket of the request's generation", () => {
  const STATES = ['READY', 'CLOSED'] as const satisfies readonly BasketState[];

  it('[T08] an applied write is verified (COMMAND) once a READY or CLOSED snapshot reaches the revision the write produced', () => {
    for (const state of STATES) {
      for (const subject of APPROVABLE) {
        for (const status of AFTER_APPROVAL) {
          const at = requestAt(subject, status);
          const meeting = meetingOf(subject);
          const lines = [meeting, ...restOf(meeting)];
          expect(judge(at, lines, appliedAt(REVISION + 1), { state })).toEqual(
            pendingFor('snapshotBehind'),
          );
          const verdict = judge(at, lines, appliedAt(REVISION), { state });
          expect(verdict).toEqual(verifiedBy('COMMAND', meeting));
          expectSettles(at, verdict);
        }
      }
    }
  });

  it('[T08] a rejection that is not a line change is FAILED with its classified reason from a READY or CLOSED snapshot', () => {
    for (const state of STATES) {
      for (const subject of APPROVABLE) {
        for (const status of AFTER_APPROVAL) {
          const at = requestAt(subject, status);
          const lines = [subject.line, ...restOf(subject.line)];
          for (const rejection of COMMAND_REJECTIONS) {
            const meaning = MEANING[rejection];
            if (meaning === 'lineChanged') continue;
            const verdict = judge(at, lines, rejectedFor(rejection), { state });
            expect(verdict).toEqual(failedFor(meaning));
            expectSettles(at, verdict);
          }
        }
      }
    }
  });

  it('[T09] a line-changed rejection is verified (MANUAL) from a READY or CLOSED snapshot when the bound line meets the request, and stale otherwise', () => {
    for (const state of STATES) {
      for (const subject of APPROVABLE) {
        for (const status of AFTER_APPROVAL) {
          const at = requestAt(subject, status);
          const meeting = meetingOf(subject);
          const { conflicting } = subject;
          for (const rejection of LINE_CHANGES) {
            const record = rejectedFor(rejection);
            const fixed = judge(at, [meeting, ...restOf(meeting)], record, { state });
            expect(fixed).toEqual(verifiedBy('MANUAL', meeting));
            expectSettles(at, fixed);
            const changed = judge(at, [conflicting, ...restOf(conflicting)], record, { state });
            expect(changed).toEqual(staleAt(conflicting));
            expectSettles(at, changed);
          }
        }
      }
    }
  });

  it('[T09] before approval a changed bound line in a READY or CLOSED snapshot is verified (MANUAL) or stale as usual, and an unchanged one settles nothing', () => {
    for (const state of STATES) {
      for (const subject of ALL_SUBJECTS) {
        for (const status of BEFORE_APPROVAL) {
          const at = requestAt(subject, status);
          expect(judge(at, [subject.line, ...restOf(subject.line)], null, { state })).toEqual(
            pendingFor('unchanged'),
          );
          if (APPROVABLE.includes(subject)) {
            const meeting = meetingOf(subject);
            const fixed = judge(at, [meeting, ...restOf(meeting)], null, { state });
            expect(fixed).toEqual(verifiedBy('MANUAL', meeting));
            expectSettles(at, fixed);
          }
          const { conflicting } = subject;
          const changed = judge(at, [conflicting, ...restOf(conflicting)], null, { state });
          expect(changed).toEqual(staleAt(conflicting));
          expectSettles(at, changed);
        }
      }
    }
  });
});

describe('no settlement without the bound line at a later version than expected', () => {
  /** Coffee at two packets after a second scan (version 2); the shopper asks for one. */
  const coffeeAtTwo = subjectAt(SUBJECTS.setQuantity, 2);
  /** The coffee line before that scan: one packet at version 1, the value the shopper asks for. */
  const older = lineAt(coffeeAtTwo.line, 1, 1);

  it('[T08] an older snapshot that shows the requested value from before the request never verifies it', () => {
    for (const status of OPEN_STATUSES) {
      const at = requestAt(coffeeAtTwo, status);
      expect(at.entry.request).toMatchObject({
        proposedQuantity: 1,
        expected: { lineVersion: 2, quantity: 2 },
      });
      expect(meetsRequest(at.entry, observedAt(older, 3))).toBe(true);
      for (const command of RECORDS) {
        const verdict = judge(at, [older, ...restOf(older)], command, { revision: 3 });
        // Only what needs no line can come of it: no result yet, a failure, or an unconfirmed write.
        let expected = pendingFor('snapshotBehind');
        if (AFTER_APPROVAL.some((approved) => approved === status)) {
          const meaning = command?.outcome === 'rejected' ? MEANING[command.rejection] : null;
          if (command === null) expected = pendingFor('awaitingResult');
          else if (meaning !== null && meaning !== 'lineChanged') expected = failedFor(meaning);
          else if (command.outcome === 'unknown' && status === 'APPROVED_PENDING') {
            expected = pendingFor('unconfirmed');
          }
        }
        expect(verdict).toEqual(expected);
      }
    }
  });

  it('[T08] an applied record whose snapshot still shows the bound line unchanged settles nothing', () => {
    for (const subject of [...APPROVABLE, coffeeAtTwo]) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        const unchanged = [subject.line, ...restOf(subject.line)];
        for (const appliedRevision of [1, REVISION - 1, REVISION]) {
          expect(judge(at, unchanged, appliedAt(appliedRevision))).toEqual(
            pendingFor('snapshotBehind'),
          );
        }
        // Once a fresh snapshot shows the write, the same record verifies the request.
        const meeting = meetingOf(subject);
        expect(judge(at, [meeting, ...restOf(meeting)], appliedAt(REVISION))).toEqual(
          verifiedBy('COMMAND', meeting),
        );
      }
    }
  });

  it('[T09] a line-changed rejection whose snapshot still shows the bound line unchanged settles nothing', () => {
    for (const subject of [...APPROVABLE, coffeeAtTwo]) {
      for (const status of AFTER_APPROVAL) {
        const at = requestAt(subject, status);
        for (const rejection of LINE_CHANGES) {
          expect(
            judge(at, [subject.line, ...restOf(subject.line)], rejectedFor(rejection)),
          ).toEqual(pendingFor('snapshotBehind'));
        }
      }
    }
    const at = requestAt(coffeeAtTwo, 'APPROVED_PENDING');
    expect(judge(at, [older, ...restOf(older)], rejectedFor('lineChanged'))).toEqual(
      pendingFor('snapshotBehind'),
    );
  });

  it('[T08] before approval a bound line below its expected version is snapshotBehind, whatever it shows', () => {
    for (const status of BEFORE_APPROVAL) {
      const at = requestAt(coffeeAtTwo, status);
      for (const quantity of [0, 1, 2, 3]) {
        const below = lineAt(coffeeAtTwo.line, 1, quantity);
        expect(judge(at, [below, ...restOf(below)])).toEqual(pendingFor('snapshotBehind'));
      }
    }
  });
});

describe('what each kind of request asks of its bound line', () => {
  it('[T09] a quantity request is met only by the requested absolute quantity on the bound line', () => {
    const queued = requestAt(SUBJECTS.setQuantity, 'QUEUED');
    const approved = requestAt(SUBJECTS.setQuantity, 'APPROVED_PENDING');
    for (const quantity of [0, 2, 3, 4, 99]) {
      const changed = changeLine(COFFEE, quantity);
      expect(judge(queued, [changed])).toEqual(staleAt(changed));
      expect(judge(approved, [changed], appliedAt(REVISION))).toEqual(staleAt(changed));
    }
    const one = changeLine(COFFEE, 1);
    expect(judge(queued, [one])).toEqual(verifiedBy('MANUAL', one));
    expect(judge(approved, [one], appliedAt(REVISION))).toEqual(verifiedBy('COMMAND', one));
  });

  it('[T10] a removal is met once the original line is a tombstone, removed by the cashier or by the approved command', () => {
    const tombstone = changeLine(BREAD, 0);
    expect(tombstone).toMatchObject({ lineId: BREAD.lineId, quantity: 0, version: 2 });
    const byHand = judge(requestAt(SUBJECTS.remove, 'DELIVERED'), [tombstone]);
    expect(byHand).toEqual(verifiedBy('MANUAL', tombstone));
    for (const status of AFTER_APPROVAL) {
      const at = requestAt(SUBJECTS.remove, status);
      expect(judge(at, [tombstone], appliedAt(REVISION))).toEqual(verifiedBy('COMMAND', tombstone));
      expect(judge(at, [tombstone], rejectedFor('lineChanged'))).toEqual(
        verifiedBy('MANUAL', tombstone),
      );
      const twoLoaves = changeLine(BREAD, 2);
      expect(judge(at, [twoLoaves], appliedAt(REVISION))).toEqual(staleAt(twoLoaves));
    }
  });

  it('[T09] a line scanned again after a removal has a new ID and is never looked at, even when it shows what the request asks for', () => {
    const breadAgain = makeLine({
      lineId: 'line-bread-again',
      sku: BREAD.sku,
      size: BREAD.size,
      unitPricePaise: BREAD.unitPricePaise,
      quantity: 1,
    });
    const breadGone = changeLine(BREAD, 0);
    const removal = requestAt(SUBJECTS.remove, 'QUEUED');
    expect(judge(removal, [breadGone, breadAgain])).toEqual(verifiedBy('MANUAL', breadGone));
    expect(judge(removal, [breadAgain])).toEqual(pendingFor('lineMissing'));

    // A quantity request whose line was removed and scanned again: the tombstone decides.
    const coffeeAgain = makeLine({
      lineId: 'line-coffee-again',
      sku: COFFEE.sku,
      size: COFFEE.size,
      unitPricePaise: COFFEE.unitPricePaise,
      quantity: 1,
    });
    const coffeeGone = changeLine(COFFEE, 0);
    const lines = [coffeeGone, coffeeAgain, ...restOf(COFFEE)];
    for (const status of OPEN_STATUSES) {
      const at = requestAt(SUBJECTS.setQuantity, status);
      expect(meetsRequest(at.entry, observedAt(coffeeAgain))).toBe(true);
      const records = BEFORE_APPROVAL.some((before) => before === status)
        ? [null]
        : [rejectedFor('lineChanged'), rejectedFor('lineRemoved'), appliedAt(REVISION)];
      for (const command of records) {
        const verdict = judge(at, lines, command);
        expect(verdict).toEqual(staleAt(coffeeGone));
        expectSettles(at, verdict);
      }
      if (status === 'UNCERTAIN') {
        expect(judge(at, lines, UNKNOWN)).toEqual(pendingFor('unconfirmed'));
      }
    }
  });

  it('[T10] a discount review is verified only with an available offer', () => {
    const offered = changeLine(RICE, 1, RICE_OFFER_PAISE);
    expect(judge(requestAt(SUBJECTS.discountReview, 'DISCUSS'), [offered])).toEqual(
      verifiedBy('MANUAL', offered),
    );
    for (const status of AFTER_APPROVAL) {
      const at = requestAt(SUBJECTS.discountReview, status);
      expect(judge(at, [offered], appliedAt(REVISION))).toEqual(verifiedBy('COMMAND', offered));
    }

    // No offer for this item: a discount on its line is a change, never the request met.
    const teaDiscounted = changeLine(TEA, 1, RICE_OFFER_PAISE);
    const noOffer = requestAt(SUBJECTS.discountReviewWithoutOffer, 'QUEUED');
    expect(judge(noOffer, [teaDiscounted])).toEqual(staleAt(teaDiscounted));

    // The line already carried a discount when the review was asked for: no offer is available.
    const alreadyDiscounted = lineAt(RICE, 2, 1, RICE_OFFER_PAISE);
    const reviewAgain: Subject = {
      name: 'discountReview',
      line: alreadyDiscounted,
      proposal: { kind: 'discountReview' },
      facts: FACTS.rice,
      meeting: null,
      conflicting: changeLine(alreadyDiscounted, 2),
    };
    const at = requestAt(reviewAgain, 'QUEUED');
    for (const line of [
      changeLine(alreadyDiscounted, 1, RICE_OFFER_PAISE),
      changeLine(alreadyDiscounted, 2, RICE_OFFER_PAISE),
      changeLine(alreadyDiscounted, 1, 0),
    ]) {
      expect(judge(at, [line])).toEqual(staleAt(line));
    }
  });

  it('[F07] the observed line carries the exact discount the register shows', () => {
    const at = requestAt(SUBJECTS.discountReview, 'QUEUED');
    const offered = changeLine(RICE, 1, RICE_OFFER_PAISE);
    const verdict = judge(at, [offered]);
    expect(verdict).toEqual(verifiedBy('MANUAL', offered));
    expect(verdict).toMatchObject({ observed: { discountPaise: 4_000 } });

    const twoBags = changeLine(RICE, 2, RICE_OFFER_PAISE);
    expect(judge(at, [twoBags])).toEqual(verifiedBy('MANUAL', twoBags));

    // A manual discount of another amount is reported as it is, and does not meet the review.
    const otherAmount = changeLine(RICE, 1, 2_500);
    const stale = judge(at, [otherAmount]);
    expect(stale).toEqual(staleAt(otherAmount));
    expect(stale).toMatchObject({ observed: { discountPaise: 2_500 } });
  });

  it('[T10] a price review is never verified, and any change to its line is stale', () => {
    const changes: readonly Line[] = [
      changeLine(TEA, 2),
      changeLine(TEA, 0),
      changeLine(TEA, 1, 1_000),
      makeLine({
        lineId: TEA.lineId,
        sku: TEA.sku,
        size: TEA.size,
        unitPricePaise: 15_000,
        quantity: 1,
        version: 2,
      }),
    ];
    for (const status of BEFORE_APPROVAL) {
      const at = requestAt(SUBJECTS.priceReview, status);
      expect(judge(at, [TEA, ...restOf(TEA)])).toEqual(pendingFor('unchanged'));
      for (const line of changes) {
        expect(meetsRequest(at.entry, observedAt(line))).toBe(false);
        for (const command of RECORDS) {
          expect(judge(at, [line, ...restOf(line)], command)).toEqual(staleAt(line));
        }
      }
    }
  });
});

describe('purity', () => {
  /**
   * Inputs that between them reach every verdict and every pending reason a request bound to a
   * line can get. `nothingToSettle` is the reason of a topic alone.
   */
  function sampleInputs(): ReconcileInput[] {
    const inputs: ReconcileInput[] = [];
    const add = (
      at: AtStatus,
      lines: readonly Line[],
      command: LedgerRecord | null,
      options: SnapshotOptions = {},
    ): void => {
      inputs.push({
        entry: at.entry,
        snapshot: basketWith(at.entry, lines, options),
        command,
        sourceHealth: options.sourceState ?? 'live',
      });
    };
    const coffee = SUBJECTS.setQuantity;
    const meeting = meetingOf(coffee);
    const queued = requestAt(coffee, 'QUEUED');
    const approved = requestAt(coffee, 'APPROVED_PENDING');
    const uncertain = requestAt(coffee, 'UNCERTAIN');
    add(requestAt(coffee, 'VERIFIED'), [meeting], null);
    add(queued, [meeting], null, { basketId: OTHER_BASKET_ID });
    add(queued, [meeting], null, { sourceHealth: 'stale' });
    add(queued, [meeting], null, { sourceState: 'stale' });
    add(approved, [meeting], appliedAt(REVISION), { sourceState: 'stale' });
    add(queued, restOf(COFFEE), null);
    add(queued, [COFFEE], null);
    add(queued, [meeting, ...restOf(meeting)], appliedAt(3));
    add(queued, [coffee.conflicting], null);
    add(approved, [meeting], null);
    add(approved, [meeting], appliedAt(REVISION + 1));
    add(approved, [meeting], appliedAt(REVISION));
    add(approved, [meeting], rejectedFor('lineChanged'));
    add(approved, [COFFEE], rejectedFor('lineRemoved'));
    add(approved, [coffee.conflicting], rejectedFor('lineChanged'));
    add(approved, [meeting], rejectedFor('basketClosed'));
    add(approved, [meeting], UNKNOWN);
    add(uncertain, [meeting], UNKNOWN);
    add(uncertain, [COFFEE], UNKNOWN);
    const rice = changeLine(RICE, 1, RICE_OFFER_PAISE);
    add(requestAt(SUBJECTS.discountReview, 'UNCERTAIN'), [rice, ...restOf(rice)], appliedAt(2));
    return inputs;
  }

  /** Every object reachable from `value`. */
  function objectsIn(value: unknown, found = new Set<unknown>()): Set<unknown> {
    if (typeof value === 'object' && value !== null && !found.has(value)) {
      found.add(value);
      for (const key of Reflect.ownKeys(value)) {
        objectsIn((value as Record<PropertyKey, unknown>)[key], found);
      }
    }
    return found;
  }

  it('[T08] reconcile changes none of its inputs', () => {
    for (const input of sampleInputs()) {
      const before = JSON.stringify(input);
      const frozen = deepFrozen(input);
      expect(() => reconcile(frozen)).not.toThrow();
      expect(JSON.stringify(frozen)).toBe(before);
    }
  });

  it('[T08] equal inputs give equal verdicts', () => {
    for (const input of sampleInputs()) {
      const first = reconcile(input);
      expect(reconcile(copyOf(input))).toEqual(first);
      expect(reconcile(input)).toEqual(first);
    }
  });

  it('[T08] a verdict is a new frozen object holding exactly the fields of its kind and nothing of its inputs', () => {
    const kinds = new Set<string>();
    const reasons = new Set<string>();
    for (const input of sampleInputs()) {
      const verdict = reconcile(input);
      kinds.add(verdict.verdict);
      expect(Object.isFrozen(verdict)).toBe(true);
      expect(reconcile(input)).not.toBe(verdict);
      const inputs = objectsIn(input);
      for (const part of objectsIn(verdict)) {
        expect(inputs.has(part)).toBe(false);
        expect(Object.isFrozen(part)).toBe(true);
      }
      switch (verdict.verdict) {
        case 'pending':
          reasons.add(verdict.reason);
          expect(Object.keys(verdict).sort()).toEqual(['reason', 'verdict']);
          break;
        case 'verified':
          expect(Object.keys(verdict).sort()).toEqual(['observed', 'origin', 'verdict']);
          expect(VerifiedOriginSchema.safeParse(verdict.origin).success).toBe(true);
          expect(RequestObservedLineSchema.safeParse(verdict.observed).error).toBeUndefined();
          break;
        case 'stale':
          expect(Object.keys(verdict).sort()).toEqual(['observed', 'verdict']);
          expect(RequestObservedLineSchema.safeParse(verdict.observed).error).toBeUndefined();
          break;
        case 'failed':
          expect(Object.keys(verdict).sort()).toEqual(['reason', 'verdict']);
          expect(FailedReasonSchema.safeParse(verdict.reason).success).toBe(true);
          break;
      }
    }
    expect([...kinds].sort()).toEqual(['failed', 'pending', 'stale', 'verified']);
    expect([...reasons].sort()).toEqual(
      [
        'awaitingResult',
        'lineMissing',
        'notOpen',
        'otherBasket',
        'snapshotBehind',
        'sourceStale',
        'unchanged',
        'unconfirmed',
      ].sort(),
    );
  });
});
