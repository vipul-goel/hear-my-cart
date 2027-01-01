/*
 * A topic for the cashier, written from the rule that it never writes to the bill. Nothing in its
 * life emits a register command, it cannot be approved, and nothing the bill shows settles it. Done
 * ends it without a change. A topic about an item keeps its item whatever becomes of the line.
 */
import {
  LineRequestSchema,
  RequestCardSchema,
  RequestSchema,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import type { LedgerRecord } from '../../../src/executor/api.js';
import type { Settlement } from '../../../src/reconcile/api.js';
import { reconcile } from '../../../src/reconcile/index.js';
import {
  Checkout,
  EVERY_TOPIC,
  RICE,
  TEA,
  TOPICS_WITH_AN_ITEM,
  TOPIC_ENDINGS,
  UNAPPROVED,
  addition,
  announcedStatuses,
  cardsIn,
  deepCopy,
  effectsOf,
  expectApplied,
  expectNoChange,
  itemIn,
  must,
  reasonOf,
  topicAbout,
  type UnapprovedStatus,
} from './checkout-harness.js';

const TOPICS_IN_EVERY_STATUS = EVERY_TOPIC.flatMap((ask) =>
  UNAPPROVED.map((status) => ({ name: ask.name, ask, status })),
);

/** The statuses that only a request which asks something of the bill can have. */
const NEVER_A_TOPIC = ['VERIFIED', 'STALE', 'FAILED', 'APPROVED_PENDING', 'UNCERTAIN'] as const;

describe('[T08] a topic never writes', () => {
  const lives = EVERY_TOPIC.flatMap((ask) =>
    TOPIC_ENDINGS.map((ending) => ({ name: `${ask.name}, ${ending.how}`, ask, ending })),
  );

  test.each(lives)(
    '[T08] $name: no action of its life emits a register command, and the bill stays as it was',
    async ({ ask, ending }) => {
      const c = new Checkout();
      const bill = deepCopy(c.basket);
      const id = c.open(ask, 'DISCUSS');
      c.approve(id);
      await ending.run(c, id);
      c.approve(id);
      await c.advanceBy(130_000);

      expect(c.status(id)).toBe(ending.status);
      expect(c.emitted).toEqual([]);
      expect(c.faulty.received).toEqual([]);
      expect(c.basket).toEqual(bill);
      for (const status of NEVER_A_TOPIC) expect(c.statusesOf(id)).not.toContain(status);
    },
  );

  test.each(TOPICS_IN_EVERY_STATUS)(
    '[T08] approving $name while $status is refused and changes nothing, whatever target it names',
    ({ ask, status }) => {
      const c = new Checkout();
      const id = c.open(ask, status);

      expect(reasonOf(c.expectApprovalRefused(id))).toBe('notAllowed');

      const approve = {
        type: 'approve',
        requestId: id,
        expectedVersion: c.request(id).version,
      } as const;
      for (const action of [
        approve,
        { ...approve, line: c.line(TEA) },
        { ...approve, item: c.itemNow('COF-F') },
      ]) {
        const { book } = c;
        const step = c.dispatch(action);
        expect(step.outcome).toBe('rejected');
        expectNoChange(step, book, 'The approval of a topic');
      }
      expect(c.status(id)).toBe(status);
    },
  );

  test.each(TOPICS_IN_EVERY_STATUS)(
    '[T08] no verdict settles $name while $status',
    async ({ ask, status }) => {
      const c = new Checkout();
      const id = c.open(ask, status);
      await c.scan('COF-F');
      const tea = c.line(TEA);
      const line = {
        revision: c.basket.revision,
        lineVersion: tea.version + 1,
        quantity: 0,
        discountPaise: 0,
      };
      const item = itemIn(c.basket, 'COF-F');
      const settlements: readonly Settlement[] = [
        ...[line, item].flatMap((observed): Settlement[] => [
          { verdict: 'verified', origin: 'MANUAL', observed },
          { verdict: 'verified', origin: 'COMMAND', observed },
          { verdict: 'stale', observed },
        ]),
        { verdict: 'failed', reason: 'registerRejected' },
        { verdict: 'failed', reason: 'basketClosed' },
      ];

      for (const settlement of settlements) {
        const { book } = c;
        const step = c.dispatch({ type: 'settle', requestId: id, settlement });
        expect(reasonOf(step)).toBe('unproven');
        expectNoChange(step, book, `A ${settlement.verdict} verdict`);
      }
      expect(c.status(id)).toBe(status);
    },
  );

  test.each(EVERY_TOPIC)(
    '[T08] reconciling $name gives no verdict, whatever the ledger says and the bill shows',
    async (ask) => {
      const c = new Checkout();
      const id = c.open(ask);
      await c.setByHand(TEA, 3);
      await c.setByHand(TEA, 0);
      const records: readonly (LedgerRecord | null)[] = [
        null,
        { outcome: 'applied', revision: c.basket.revision },
        { outcome: 'rejected', rejection: 'itemOnBill' },
        { outcome: 'rejected', rejection: 'lineChanged' },
        { outcome: 'rejected', rejection: 'basketClosed' },
        { outcome: 'unknown' },
      ];

      for (const command of records) {
        expect(
          reconcile({
            entry: c.entry(id),
            snapshot: c.basket,
            command,
            sourceHealth: 'live',
          }),
        ).toEqual({ verdict: 'pending', reason: 'nothingToSettle' });
      }
      expect(c.status(id)).toBe('DELIVERED');
    },
  );

  test.each(EVERY_TOPIC)(
    '[T08] Done ends $name as REVIEWED_NO_CHANGE, told once, with no change of the bill',
    async (ask) => {
      const c = new Checkout();
      const id = c.open(ask);
      const bill = deepCopy(c.basket);

      const step = c.done(id);
      await c.settle();

      expectApplied(step, 'Done');
      expect(c.request(id)).toMatchObject({
        status: 'REVIEWED_NO_CHANGE',
        decision: 'reviewedNoChange',
        commandId: null,
        observed: null,
      });
      expect(announcedStatuses(effectsOf(step), id)).toEqual(['REVIEWED_NO_CHANGE']);
      expect(c.basket).toEqual(bill);
      expect(c.emitted).toEqual([]);
    },
  );
});

describe('[T08] a record of a topic that claims something of the bill', () => {
  /** What a request holds besides its target once it has one of these statuses. */
  function claimOf(status: (typeof NEVER_A_TOPIC)[number], queuedAt: number, observed: unknown) {
    const closed = status === 'VERIFIED' || status === 'STALE' || status === 'FAILED';
    return {
      status,
      decision: 'approved',
      commandId: 'cmd-claimed',
      origin: status === 'VERIFIED' ? 'COMMAND' : null,
      failedReason: status === 'FAILED' ? 'registerRejected' : null,
      observed: status === 'VERIFIED' || status === 'STALE' ? observed : null,
      timestamps: {
        queuedAt,
        approvedAt: queuedAt + 1_000,
        closedAt: closed ? queuedAt + 2_000 : null,
        updatedAt: queuedAt + 2_000,
      },
    };
  }

  test.each(NEVER_A_TOPIC)(
    '[T08] the same claim of %s is a valid record of an addition',
    (status) => {
      const c = new Checkout();
      const request = c.addition(c.open(addition()));
      const quantity = status === 'STALE' ? 2 : 1;
      const observed = {
        revision: request.sentAtRevision + 1,
        activeLine: { lineId: 'line-new', lineVersion: 1, quantity, discountPaise: 0 },
      };
      const claim = claimOf(status, request.timestamps.queuedAt, observed);
      expect(RequestSchema.safeParse({ ...request, ...claim }).success).toBe(true);
    },
  );

  const claims = EVERY_TOPIC.flatMap((ask) =>
    NEVER_A_TOPIC.map((status) => ({ name: ask.name, ask, status })),
  );

  test.each(claims)(
    '[T08] the record schema refuses $name that is $status, and so does the card',
    ({ ask, status }) => {
      const c = new Checkout();
      const id = c.open(ask);
      const request = c.request(id);
      expect(RequestSchema.safeParse(request).success).toBe(true);
      const { queuedAt } = request.timestamps;
      const line = { revision: 9, lineVersion: 2, quantity: 1, discountPaise: 0 };
      const item = { revision: 9, activeLine: null };

      for (const observed of [null, line, item]) {
        const claim = claimOf(status, queuedAt, observed);
        expect(RequestSchema.safeParse({ ...request, ...claim }).success).toBe(false);
        expect(
          RequestSchema.safeParse({
            ...request,
            ...claim,
            decision: null,
            commandId: null,
            origin: status === 'VERIFIED' ? 'MANUAL' : null,
            timestamps: { ...claim.timestamps, approvedAt: null },
          }).success,
        ).toBe(false);
      }
      expect(RequestSchema.safeParse({ ...request, status }).success).toBe(false);

      const card = c.card(id);
      expect(RequestCardSchema.safeParse(card).success).toBe(true);
      expect(
        RequestCardSchema.safeParse({
          ...card,
          status,
          origin: status === 'VERIFIED' ? 'MANUAL' : null,
          failedReason: status === 'FAILED' ? 'registerRejected' : null,
          actions: [],
        }).success,
      ).toBe(false);
      expect(
        RequestCardSchema.safeParse({ ...card, actions: [...card.actions, 'ApplyRequest'] })
          .success,
      ).toBe(false);
    },
  );

  test.each(EVERY_TOPIC)(
    '[T08] the record schema refuses $name with an approval or a command',
    (ask) => {
      const c = new Checkout();
      const request: Request = c.request(c.open(ask));
      const { timestamps } = request;
      const approvedAt = timestamps.queuedAt;
      for (const change of [
        { commandId: 'cmd-claimed' },
        { decision: 'approved' },
        {
          decision: 'approved',
          commandId: 'cmd-claimed',
          timestamps: { ...timestamps, approvedAt },
        },
      ]) {
        expect(RequestSchema.safeParse({ ...request, ...change }).success).toBe(false);
      }
    },
  );
});

interface LineEdit {
  readonly edit: string;
  readonly run: (c: Checkout) => Promise<void>;
  /** What the rice line shows after the edit. */
  readonly after: { readonly quantity: number; readonly discountPaise: number };
}

const LINE_EDITS: readonly LineEdit[] = [
  {
    edit: 'a quantity change',
    run: (c) => c.setByHand(RICE, 4),
    after: { quantity: 4, discountPaise: 0 },
  },
  {
    edit: 'another scan of it',
    run: (c) => c.scan(RICE),
    after: { quantity: 2, discountPaise: 0 },
  },
  {
    edit: 'an offer',
    run: (c) => c.offerByHand(),
    after: { quantity: 1, discountPaise: 4_000 },
  },
  {
    edit: 'its removal',
    run: (c) => c.setByHand(RICE, 0),
    after: { quantity: 0, discountPaise: 0 },
  },
  {
    edit: 'its removal and a new scan',
    run: async (c) => {
      await c.setByHand(RICE, 0);
      await c.scan(RICE);
    },
    after: { quantity: 0, discountPaise: 0 },
  },
];

describe('[T09] a topic about a line that changes', () => {
  const cases = TOPICS_WITH_AN_ITEM.flatMap((topic) =>
    LINE_EDITS.flatMap((edit) => UNAPPROVED.map((status) => ({ topic, status, ...edit }))),
  );

  test.each(cases)(
    '[T09] $edit neither ends nor changes a $status topic $topic about rice, and its card still names rice',
    async ({ topic, status, run, after }) => {
      const c = new Checkout();
      const id = c.open(topicAbout(topic, RICE), status);
      const { lineId } = c.line(RICE);
      const entry = deepCopy(c.entry(id));
      const card = deepCopy(c.card(id));
      const mark = c.mark();

      await run(c);

      expect(c.lineById(lineId)).toMatchObject(after);
      expect(c.book.open).toEqual(entry);
      expect(c.card(id)).toEqual(card);
      expect(card).toMatchObject({ itemName: 'Rice', size: '5 kg', lineId });
      expect(c.effectsSince(mark), 'nothing is said, shown or published about it').toEqual([]);

      const step = c.done(id);
      expectApplied(step, 'Done after the change');
      expect(cardsIn(effectsOf(step)).map((effect) => effect.card)).toEqual([
        expect.objectContaining({ itemName: 'Rice', lineId, status: 'REVIEWED_NO_CHANGE' }),
      ]);
      expect(c.emitted).toEqual([]);
    },
  );

  test.each(TOPICS_WITH_AN_ITEM)(
    '[T09] a topic %s whose line changed between the readback and the yes is not sent',
    async (topic) => {
      const c = new Checkout();
      expectApplied(c.draft(topicAbout(topic, RICE)), 'The draft');
      await c.setByHand(RICE, 2);

      const step = c.submit();

      expect(reasonOf(step)).toBe('targetChanged');
      expect(c.book.open).toBeNull();
      expect(cardsIn(c.effectsSince())).toEqual([]);
    },
  );

  test('[T09] the same quantity change that leaves a topic alone ends a request of that line, so the edits above are real ones', async () => {
    const c = new Checkout();
    const line = c.line(RICE);
    const proposal = { kind: 'setQuantity', quantity: 2 } as const;
    const facts = { itemName: 'Rice', offerDiscountPaise: null };
    const basketState = c.basket.state;
    expectApplied(c.dispatch({ type: 'draft', line, proposal, facts, basketState }), 'The draft');
    expectApplied(c.submit(), 'The submit');
    const { request } = must(c.book.open, 'the open request');
    LineRequestSchema.parse(request);

    await c.setByHand(RICE, 4);

    const ended: RequestStatus = c.status(request.requestId);
    expect(ended).toBe('STALE');
  });
});

describe('[T08] what becomes of a topic in every open status', () => {
  const outcomes = EVERY_TOPIC.flatMap((ask) =>
    UNAPPROVED.map((status: UnapprovedStatus) => ({ name: ask.name, ask, status })),
  );

  test.each(outcomes)(
    '[T08] $name can be marked as done, declined and withdrawn while $status',
    ({ ask, status }) => {
      for (const [act, ended] of [
        ['done', 'REVIEWED_NO_CHANGE'],
        ['decline', 'DECLINED'],
        ['withdraw', 'WITHDRAWN'],
      ] as const) {
        const c = new Checkout();
        const id = c.open(ask, status);
        expectApplied(c[act](id), act);
        expect(c.status(id)).toBe(ended);
        expect(c.card(id).actions).toEqual([]);
        expect(c.emitted).toEqual([]);
      }
    },
  );
});
