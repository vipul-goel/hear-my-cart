import {
  LINE_TOPICS,
  REQUEST_TOPICS,
  RequestSchema,
  isAddition,
  isLineTopic,
  isTerminalRequestStatus,
  type LineId,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { DraftFacts, VoiceFacades } from '../../../services/facade.js';
import { statedByStatus } from '../../session/facts/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { draftReadback } from '../../templates/readback/index.js';
import { staffedCall, type ConversationHarness } from '../controller/test-support.js';

/*
 * What a call says of the two kinds of request that change no line, an addition and a topic
 * (docs/FEATURES.md, F05 and F06). Each is read back as one question for the cashier, and an open one
 * can be withdrawn after a yes or a 1 to the offer in the words of its kind. Each test makes the
 * request directly through the facades; the call then tells its status. The words for a topic without
 * a line name no item and state nothing of the bill; an addition is spoken of as a request for its
 * item.
 */

const ITEM = { sku: 'COF-F', variant: STANDARD_VARIANT } as const;
const TO_WITHDRAW = 'Please say yes to withdraw it, or no to keep it.';
/** The offer to withdraw each kind of request, in the words of its kind. */
const WITHDRAW = {
  'an addition': `Do you want to withdraw your request to add filter coffee? ${TO_WITHDRAW}`,
  'a topic alone': `Do you want to withdraw your request to the cashier? ${TO_WITHDRAW}`,
  'a topic about a line': `Do you want to withdraw your request to the cashier about the instant coffee? ${TO_WITHDRAW}`,
} as const;
/** An item of the sample bill or of the addition, a count of packets, or an amount. */
const NAMES_A_FACT = /coffee|rice|bread|tea\b|packet|rupee|total|\d/iu;

type Made = (
  facades: VoiceFacades,
  lineId: LineId,
) => {
  readonly ok: boolean;
  readonly value?: DraftFacts;
};
const addition: Made = ({ draft }) => draft.createAddition(ITEM, 1);
const plainTopic: Made = ({ draft }) => draft.createTopic({ topic: 'bag', lineId: null });
const lineTopic: Made = ({ draft }, lineId) => draft.createTopic({ topic: 'itemQuestion', lineId });
const KINDS = [
  ['an addition', addition],
  ['a topic alone', plainTopic],
  ['a topic about a line', lineTopic],
] as const;

function drafted(facades: VoiceFacades, make: Made): DraftFacts {
  const view = facades.query.view();
  const line = view.available ? view.lines[0] : undefined;
  if (line === undefined) throw new Error('expected a line on the bill');
  const { value } = make(facades, line.lineId);
  if (value === undefined) throw new Error('expected a draft');
  return value;
}

/** Drafts a request and sends it with a consumed consent for that draft, then lets the call speak. */
async function sent(h: ConversationHarness, make: Made): Promise<Request> {
  const { draft, targetVersion } = drafted(h.fakes, make);
  const made = h.fakes.request.submit({
    id: 'a-consent',
    call: h.fakes.callHandle,
    subject: { kind: 'draft', draftId: draft.draftId },
    targetVersion,
    state: 'consumed',
  });
  if (!made.ok) throw new Error(`expected a request, not ${made.error}`);
  expect(RequestSchema.parse(made.value)).toEqual(made.value);
  await h.settle();
  return made.value;
}

/** What the record of a request takes on with a status: a decision, or what came of the request. */
function takesOn(request: Request, status: RequestStatus): object {
  /** The item of an addition in the snapshot after the one it was sent at, with this quantity. */
  const shown = (quantity: number): object => {
    if (!isAddition(request)) return {};
    const activeLine = { lineId: 'added-line', lineVersion: 1, quantity, discountPaise: 0 };
    return { observed: { revision: request.sentAtRevision + 1, activeLine } };
  };
  const asked = isAddition(request) ? request.quantity : 0;
  switch (status) {
    case 'DISCUSS':
      return { decision: 'discuss' };
    case 'APPROVED_PENDING':
      return { decision: 'approved', commandId: 'an-approved-command' };
    case 'VERIFIED':
      return { origin: 'COMMAND', ...shown(asked) };
    case 'STALE':
      return shown(asked + 1);
    case 'REVIEWED_NO_CHANGE':
      return { decision: 'reviewedNoChange' };
    case 'DECLINED':
      return { decision: 'declined' };
    case 'EXPIRED':
      return { expiredReason: 'timeout' };
    case 'FAILED':
      return { failedReason: 'registerRejected' };
    default:
      return {};
  }
}

/**
 * The caller's request in its next status, as the product records it, told to the call. The
 * contracts check the whole record first, so one that no request of its kind can have fails the
 * test before the call hears of it.
 */
function moved(h: ConversationHarness, status: RequestStatus): Request {
  const now = h.fakes.request.latest();
  if (now === null) throw new Error('expected a request');
  const at = h.scheduler.now();
  const next = RequestSchema.parse({
    ...now,
    ...takesOn(now, status),
    status,
    version: now.version + 1,
    timestamps: {
      ...now.timestamps,
      approvedAt: status === 'APPROVED_PENDING' ? at : now.timestamps.approvedAt,
      closedAt: isTerminalRequestStatus(status) ? at : null,
      updatedAt: at,
    },
  });
  const told = h.fakes.requests.update(next.requestId, next);
  expect(told).toEqual(next);
  return told;
}

describe('[F05] a draft that changes or reviews no line', () => {
  const READ_BACK = /^Ask the cashier [^?.]+\? Please say yes to send it, or no to cancel it\.$/u;

  it.each(KINDS)(
    '[F05] %s is read back as one question for the cashier, then the sentence that asks for a yes',
    (_, make) => {
      const facades = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
      expect(draftReadback(drafted(facades, make))).toMatch(READ_BACK);
    },
  );

  it.each(REQUEST_TOPICS)(
    '[F05] so is the topic %s, alone, and it names no item and no amount',
    (topic) => {
      const facades = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
      const made = facades.draft.createTopic({ topic, lineId: null });
      if (!made.ok) throw new Error('expected a draft');
      const readback = draftReadback(made.value);
      expect(readback).toMatch(READ_BACK);
      expect(readback).not.toMatch(NAMES_A_FACT);
    },
  );
});

describe('[F06] a call with such a request open', () => {
  it.each(KINDS)(
    '[F06] %s: its status is said, 6 offers to withdraw it in its own words, and only a 1 to that withdraws it',
    async (name, make) => {
      const h = await staffedCall();
      const request = await sent(h, make);
      expect(h.fresh()).toEqual(['Sending your request.']);

      // A key 1 and a yes have no question to answer yet, so neither sends or withdraws anything.
      h.press('1');
      await h.settle();
      h.speak('yes');
      await h.settle();
      h.fresh();
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.fakes.calls.filter(({ method }) => method === 'request.withdraw')).toEqual([]);

      h.press('6');
      await h.settle();
      expect(h.fresh()).toEqual(['Sending your request.', WITHDRAW[name]]);
      expect(h.callSession.gate.pending()?.subject).toEqual({
        kind: 'withdrawal',
        requestId: request.requestId,
      });
      expect(h.fakes.calls.filter(({ method }) => method === 'request.withdraw')).toEqual([]);
      expect(h.capture.records().filter(({ event }) => event === 'draftDialogFailed')).toEqual([]);

      await h.armReadback();
      h.press('1');
      await h.settle();
      expect(h.fakes.calls.filter(({ method }) => method === 'request.withdraw')).toHaveLength(1);
      expect(h.fakes.requests.sent()).toHaveLength(1);
      expect(h.callSession.gate.pending()).toBeNull();
    },
  );

  /** Every way each of the two can go once the cashier has discussed it, to its end. */
  const APPROVED = ['DELIVERED', 'DISCUSS', 'APPROVED_PENDING'] as const;
  const DISCUSSED = ['DELIVERED', 'DISCUSS'] as const;
  const WAYS: readonly (readonly [string, Made, readonly RequestStatus[]])[] = [
    ['an addition', addition, [...APPROVED, 'VERIFIED']],
    ['an addition', addition, [...APPROVED, 'UNCERTAIN', 'VERIFIED']],
    ['an addition', addition, [...APPROVED, 'FAILED']],
    ['an addition', addition, [...APPROVED, 'STALE']],
    ...(['STALE', 'DECLINED', 'WITHDRAWN', 'EXPIRED'] as const).map(
      (end) => ['an addition', addition, [...DISCUSSED, end]] as const,
    ),
    ...(['REVIEWED_NO_CHANGE', 'DECLINED', 'WITHDRAWN', 'EXPIRED'] as const).map(
      (end) => ['a topic alone', plainTopic, [...DISCUSSED, end]] as const,
    ),
  ];
  const rows = (name: string) =>
    WAYS.filter(([kind]) => kind === name).map(
      ([kind, make, way]) => [kind, way.join(', '), make, way] as const,
    );

  it.each(rows('a topic alone'))(
    '[F06] %s, %s: no word of its status names an item or an amount, up to its end',
    async (_name, _way, make, way) => {
      const h = await staffedCall();
      await sent(h, make);
      const said = h.fresh();
      for (const status of way) {
        h.tracker.finish();
        const now = moved(h, status);
        expect(statedByStatus(now, h.fakes.query.view())).toEqual([]);
        await h.settle();
        const words = h.fresh();
        expect(words, status).toHaveLength(1);
        said.push(...words);
      }
      for (const words of said) expect(words).not.toMatch(NAMES_A_FACT);
      // The lines are the call's own templates over the request as it stood.
      const last = h.fakes.request.latest();
      expect(last?.status).toBe(way.at(-1));
      expect(said.at(-1)).toBe(requestStatusAnswer(last, h.fakes.query.view()));
    },
  );

  /**
   * An addition is spoken of as a request for its item. What came of it on the bill is told from the
   * bill, which in these calls never shows the item: so the two ends that are about the bill give no
   * line here, and no line of any status names a count or an amount.
   */
  const TOLD_FROM_THE_BILL: readonly RequestStatus[] = ['VERIFIED', 'STALE'];
  it.each(rows('an addition'))(
    '[F06] %s, %s: each line of its status is the template over the request, and none names a count or an amount',
    async (_name, _way, make, way) => {
      const h = await staffedCall();
      await sent(h, make);
      const said = h.fresh();
      for (const status of way) {
        h.tracker.finish();
        const now = moved(h, status);
        await h.settle();
        const words = h.fresh();
        // An approval has no line of its own: a notice tells it, when the register takes longer.
        const silent = status === 'APPROVED_PENDING' || TOLD_FROM_THE_BILL.includes(status);
        expect(words, status).toEqual(
          silent ? [] : [requestStatusAnswer(now, h.fakes.query.view())],
        );
        said.push(...words);
      }
      for (const words of said) expect(words).not.toMatch(/packet|rupee|total|\d/iu);
      expect(h.fakes.request.latest()?.status).toBe(way.at(-1));
    },
  );
});

describe('[F06] what the cashier does with a topic, in words that fit one without an item', () => {
  const DISCUSS = 'The cashier would like to check with you.';
  const DONE = 'The cashier marked your request as done.';

  it.each([
    ['about a line', lineTopic, WITHDRAW['a topic about a line']],
    ['for a bag', plainTopic, WITHDRAW['a topic alone']],
    [
      'about paying',
      ({ draft }) => draft.createTopic({ topic: 'payment', lineId: null }),
      WITHDRAW['a topic alone'],
    ],
  ] satisfies (readonly [string, Made, string])[])(
    '[F06] a topic %s: said as it happens, and the same when the caller asks with 6, with the offer to withdraw it while it is open',
    async (_, make, offer) => {
      const h = await staffedCall();
      await sent(h, make);
      moved(h, 'DELIVERED');
      await h.settle();
      h.fresh();
      h.tracker.finish();

      moved(h, 'DISCUSS');
      await h.settle();
      expect(h.fresh()).toEqual([DISCUSS]);
      h.tracker.finish();
      h.press('6');
      await h.settle();
      expect(h.fresh()).toEqual([DISCUSS, offer]);
      h.tracker.finish();

      // The offer to withdraw it still waits: it ends with the request, as for every other request.
      moved(h, 'REVIEWED_NO_CHANGE');
      await h.settle();
      expect(h.fresh()).toEqual([
        DONE,
        'The status of your request changed, so it was not withdrawn. You can ask for its status.',
      ]);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.fakes.calls.filter(({ method }) => method === 'request.withdraw')).toEqual([]);
      h.tracker.finish();
      h.press('6');
      await h.settle();
      expect(h.fresh()).toEqual([DONE]);
    },
  );

  const EVERY_TOPIC: readonly (readonly [string, Made])[] = [
    ...REQUEST_TOPICS.map((topic): [string, Made] => [
      `${topic}, alone`,
      ({ draft }) => draft.createTopic({ topic, lineId: null }),
    ]),
    ...LINE_TOPICS.map((topic): [string, Made] => [
      `${topic}, about a line`,
      ({ draft }, lineId) => draft.createTopic({ topic, lineId }),
    ]),
  ];
  it.each(EVERY_TOPIC)(
    '[F06] %s: the two lines are the same from every view, and the record of spoken facts has nothing of them',
    async (_, make) => {
      const h = await staffedCall();
      await sent(h, make);
      const bill = h.fakes.query.view();
      for (const [status, words] of [
        ['DISCUSS', DISCUSS],
        ['REVIEWED_NO_CHANGE', DONE],
      ] as const) {
        const request = moved(h, status);
        for (const view of [
          bill,
          { available: false, reason: 'stale' },
          { available: false, reason: 'gap' },
          { available: false, reason: 'notLinked' },
        ] as const) {
          expect(requestStatusAnswer(request, view)).toBe(words);
          expect(statedByStatus(request, view)).toEqual([]);
        }
      }
    },
  );

  it.each([
    ['DECLINED', 'The cashier declined your request for instant coffee.'],
    ['WITHDRAWN', 'You withdrew your request for instant coffee.'],
  ] as const)(
    '[F08] a topic about a line that ends %s still names its item and its quantity, and the record has that quantity',
    async (status, words) => {
      const h = await staffedCall();
      const sentTopic = await sent(h, lineTopic);
      if (!isLineTopic(sentTopic)) throw new Error('expected a topic about a line');
      const request = moved(h, status);
      const view = h.fakes.query.view();
      expect(requestStatusAnswer(request, view)).toBe(`${words} Two packets are on the register.`);
      expect(statedByStatus(request, view)).toEqual([
        { field: 'quantity', lineId: sentTopic.lineId },
      ]);
    },
  );

  it('[F06] an addition that the cashier wants to discuss is about its item, and names it', async () => {
    const h = await staffedCall();
    await sent(h, addition);
    const request = moved(h, 'DISCUSS');
    expect(requestStatusAnswer(request, h.fakes.query.view())).toBe(
      'The cashier would like to check your request for filter coffee with you.',
    );
  });
});
