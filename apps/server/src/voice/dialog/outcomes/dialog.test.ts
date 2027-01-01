import {
  EXPIRED_REASONS,
  FAILED_REASONS,
  RequestSchema,
  isTerminalRequestStatus,
  type ExpiredReason,
  type FailedReason,
  type Request,
  type RequestKind,
  type RequestObservedLine,
  type RequestStatus,
  type Sku,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider } from '../../../ai/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { BasketView, LineFacts, VoiceFacades } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import { configFor } from '../controller/test-support.js';
import { lineChangeKey } from '../types.js';
import {
  createOutcomesDialog,
  type OutcomeAnnouncement,
  type OutcomeLine,
  type OutcomeWords,
  type OutcomesDialog,
} from './index.js';

/*
 * The words of the outcomes dialog, asked of the dialog alone over the fake facades
 * (docs/FEATURES.md, F06, F08 and sections 7.4 and 7.5; docs/EDGE_CASES.md, EC-DELIV, EC-APPR,
 * EC-READY and EC-CALL; docs/TEST_PLAN.md, T07 to T11 and T14). For each announcement the tests
 * check every line given: its priority, its coalescing key, the place of a last sentence that
 * names a key, its words with and without that sentence, from a view that is available and from
 * one that is not, and whether the call then ends.
 *
 * What the words keep to:
 * - a line about an open state is said only while the request still stands in that state as the
 *   line is sent; when the request facade gives no request or cannot be read, the line is said.
 *   Two lines are the exceptions. The line that a request is uncertain is said the first time it
 *   is sent whatever came after it, and when it is said again, only while the request still
 *   stands. In a solo demo, the line that the simulated cashier received the request and is
 *   checking it, sent once the request has moved on from DELIVERED or a newer request is the
 *   latest, gives only "The simulated cashier received your request."; from a view that is not
 *   available, it gives nothing. It names no key (`keyed` true or false);
 * - a refused Ready says that the basket cannot be marked ready yet only while the view as the line
 *   is sent shows the basket scanning; otherwise, as for a refused End, that the checkout cannot be
 *   finished yet;
 * - once the lane has ended, no line about an open state is said, and a status is worded as for a
 *   call with no bill: no item, no amount and no offer of a new request. So it is once the checkout
 *   has completed. Once the lane or the checkout has ended, the review total is said without
 *   "Press 7 to hear it again.";
 * - every amount is read from the view as the line is sent, and none is said from a view that is
 *   not available;
 * - that the earlier review total no longer stands is said without the total now only while the
 *   status of a request, given after it and not rendered yet, would give that total from the same
 *   view; it then states no total. In every other case it gives and states the total;
 * - once that line was said without the total, the status that was to give it never leaves it out:
 *   when its own words give no total, as the bill changed meanwhile, it ends with the total now, or
 *   with why there is none. Nothing is added to words that say the bill cannot be read, nor once the
 *   lane or the checkout has ended;
 * - no line says paid or payment, and no line holds a currency sign or a digit other than the key
 *   it names.
 */

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const DELIVERED = 'Your request was delivered.';
const SOLO_RECEIVED = 'The simulated cashier received your request and is checking it.';
const SOLO_RECEIVED_BEFORE = 'The simulated cashier received your request.';
const DISCUSS = 'The cashier would like to check the item with you.';
const UNCERTAIN = 'I can’t confirm the change yet. Please check with the cashier.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const CONFIRMED_NO_BILL =
  'The register confirmed your request. Current bill details are unavailable right now.';
const NEW_REQUEST = 'You can make a new request.';

const RECEIPT_OUTSTANDING =
  'The register has not yet confirmed that your request is on the cashier’s screen.';
const READY_BLOCKED_RICE =
  'Your basket cannot be marked ready yet, because your request for rice is still open. Press 6 for its status.';
const READY_BLOCKED =
  'Your basket cannot be marked ready yet, because your request is still open. Press 6 for its status.';
const END_BLOCKED_RICE =
  'The checkout cannot be finished yet, because your request for rice is still open. Press 6 for its status.';
const END_BLOCKED =
  'The checkout cannot be finished yet, because your request is still open. Press 6 for its status.';
const READY_860 =
  'Your basket is marked ready for checkout. Your current total is eight hundred sixty rupees. Press 7 to hear it again.';
const NO_LONGER_READY_960 =
  'Your basket is no longer marked ready. Your current total is nine hundred sixty rupees. Press 7 to hear it again.';
const READY_STALE =
  'Your basket was marked ready for checkout. The total is unavailable right now, because the register has stopped sending updates. Press 7 to hear it again.';
const READY_GAP =
  'Your basket was marked ready for checkout. The total is unavailable right now, because some updates from the register were missed. Press 7 to hear it again.';
const READY_NO_BILL =
  'Your basket was marked ready for checkout. The total is unavailable right now, because this call is not connected to a bill. Press 7 to hear it again.';
const READY_PRICES_INCOMPLETE =
  'Your basket is marked ready for checkout. The total is unavailable, because the price information is incomplete. Press 7 to hear it again.';
const READY_DISCOUNTS_INCOMPLETE =
  'Your basket is marked ready for checkout. The total is unavailable, because the discount information is incomplete. Press 7 to hear it again.';
const TOTAL_860 = 'Your current total is eight hundred sixty rupees.';
const WITHDRAWN_ALONE =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const WITHDRAWN_900 =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is nine hundred rupees.';
const WITHDRAWN_1140 =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand one hundred forty rupees.';
const WITHDRAWN_PRICES_INCOMPLETE =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. The total is unavailable, because the price information is incomplete.';
const WITHDRAWN_DISCOUNTS_INCOMPLETE =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. The total is unavailable, because the discount information is incomplete.';
const WITHDRAWN_960 =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is nine hundred sixty rupees.';
const WITHDRAWN_STALE =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. The total is unavailable right now, because the register has stopped sending updates.';
const WITHDRAWN_GAP =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. The total is unavailable right now, because some updates from the register were missed.';
const WITHDRAWN_NO_BILL =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. The total is unavailable right now, because this call is not connected to a bill.';
const CLOSING =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
const UNRESOLVED_COFFEE =
  'Your request for instant coffee was approved, but the register has not confirmed the change. Please check with the cashier.';
const UNRESOLVED =
  'Your request was approved, but the register has not confirmed the change. Please check with the cashier.';
const RESET_ENDS =
  'The cashier reset this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const CANCELLED_ENDS =
  'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const SESSION_ENDS =
  'The checkout session has ended, so this call will end now. To carry on, call again and ask the cashier for a new code.';

/** The last sentence of a line that names a key, as a line said without it leaves it out. */
const STATUS_KEY = ' Press 6 for its status.';
const REPEAT_KEY = ' Press 7 to hear it again.';
/** The same two sentences as they are said while speech is on. */
const STATUS_WORDS = ' You can ask for its status.';
const REPEAT_WORDS = ' Say repeat to hear it again.';

/** The words of a line said without its last sentence, which names a key. */
function withoutKey(words: string, sentence: string): string {
  if (!words.endsWith(sentence)) throw new Error('The words do not end with that sentence.');
  return words.slice(0, words.length - sentence.length);
}

type LaneEndReason = Extract<OutcomeAnnouncement, { readonly kind: 'laneEnded' }>['reason'];

const LANE_ENDS: readonly { readonly reason: LaneEndReason; readonly words: string }[] = [
  { reason: 'laneReset', words: RESET_ENDS },
  { reason: 'laneCancelled', words: CANCELLED_ENDS },
  { reason: 'sessionEnded', words: SESSION_ENDS },
];

/* ------------------------------------------------------------------------------------------ *
 * The dialog over the fake facades
 * ------------------------------------------------------------------------------------------ */

const COFFEE: Sku = 'COF-I';
const RICE: Sku = 'RIC';
const BREAD: Sku = 'BRD';
const TEA: Sku = 'TEA';

const STALE_VIEW: BasketView = Object.freeze({ available: false, reason: 'stale' });
const GAP_VIEW: BasketView = Object.freeze({ available: false, reason: 'gap' });
const NO_BILL: BasketView = Object.freeze({ available: false, reason: 'notLinked' });
const NOT_AVAILABLE: readonly BasketView[] = [STALE_VIEW, GAP_VIEW, NO_BILL];

/** What the dialog's facades give, as the test sets it: the fake's own until then. */
interface Controls {
  /** The request facade's latest request. */
  latest: () => Request | null;
  /** The request facade's open request. */
  open: () => Request | null;
  /** The query facade's view of the call's basket. */
  view: () => BasketView;
}

interface Bench {
  readonly fakes: FakeFacades;
  readonly controls: Controls;
  readonly dialog: OutcomesDialog;
}

/** The outcomes dialog of a call linked to a staffed lane, or of a solo demo, on the sample basket. */
function bench(start: 'linked' | 'solo' = 'linked'): Bench {
  const scheduler = createFakeScheduler(1_000_000);
  const fakes = createFakeFacades({ clock: scheduler, start });
  const controls: Controls = {
    latest: () => fakes.request.latest(),
    open: () => fakes.request.open(),
    view: () => fakes.query.view(),
  };
  const facades: VoiceFacades = {
    query: {
      view: () => controls.view(),
      onNotice: (listener) => fakes.query.onNotice(listener),
      close: () => {
        fakes.query.close();
      },
    },
    draft: fakes.draft,
    request: {
      open: () => controls.open(),
      latest: () => controls.latest(),
      submit: (consent) => fakes.request.submit(consent),
      withdraw: (consent) => fakes.request.withdraw(consent),
    },
    session: fakes.session,
  };
  const config = configFor();
  const logger = createLogger({ destination: createLineCapture().destination });
  const dialog = createOutcomesDialog({
    call: fakes.callHandle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents: createFakeIntentProvider({
      clock: scheduler,
      scheduler,
      logger,
      timeoutMs: config.timing.modelTimeoutMs,
    }),
    facades,
  });
  return { fakes, controls, dialog };
}

/** The line of an item on the bill now. */
function lineNow(b: Bench, sku: Sku): LineFacts {
  const line = b.fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line;
}

/** The view of the bill now, which must be available. */
function billNow(b: Bench): BasketView {
  const view = b.fakes.query.view();
  if (!view.available) throw new Error('The bill cannot be read.');
  return view;
}

/** The bound line as the bill shows it now, on the bill or removed. */
function observedNow(b: Bench, line: LineFacts): RequestObservedLine {
  const view = b.fakes.query.view();
  if (!view.available) throw new Error('The bill cannot be read.');
  const now = [...view.lines, ...view.removed].find((found) => found.lineId === line.lineId);
  if (now === undefined) throw new Error('The line is not in the view.');
  return {
    revision: view.revision,
    lineVersion: now.version,
    quantity: now.quantity,
    discountPaise: now.discountPaise,
  };
}

/** How a request settled, where its status needs it. */
interface Settled {
  readonly id?: string;
  readonly version?: number;
  readonly origin?: VerifiedOrigin;
  readonly expiredReason?: ExpiredReason;
  readonly failedReason?: FailedReason;
  readonly observed?: RequestObservedLine;
}

const AT = 1_000_000;
const APPROVED_STATUSES: ReadonlySet<RequestStatus> = new Set([
  'APPROVED_PENDING',
  'UNCERTAIN',
  'FAILED',
]);
const DECISION_OF: Partial<Record<RequestStatus, Request['decision']>> = {
  DISCUSS: 'discuss',
  DECLINED: 'declined',
  REVIEWED_NO_CHANGE: 'reviewedNoChange',
};

/**
 * A request record, checked against the record schema: bound to `line` as it was when the shopper
 * confirmed it, in `status`. A quantity change asks for one; a removal for zero.
 */
function record(
  line: LineFacts,
  kind: RequestKind,
  status: RequestStatus,
  settled: Settled = {},
): Request {
  const origin = status === 'VERIFIED' ? (settled.origin ?? 'COMMAND') : null;
  const approved = APPROVED_STATUSES.has(status) || origin === 'COMMAND';
  const sameLine: RequestObservedLine = {
    revision: 1,
    lineVersion: line.version,
    quantity: line.quantity,
    discountPaise: line.discountPaise,
  };
  return RequestSchema.parse({
    requestId: settled.id ?? 'outcome-request-1',
    version: settled.version ?? 1,
    basketId: 'fake-basket',
    generation: 1,
    lineId: line.lineId,
    kind,
    expected: {
      lineVersion: line.version,
      quantity: line.quantity,
      unitPricePaise: line.unitPricePaise,
      discountPaise: line.discountPaise,
    },
    proposedQuantity: kind === 'setQuantity' ? 1 : kind === 'remove' ? 0 : null,
    status,
    decision: approved ? 'approved' : (DECISION_OF[status] ?? null),
    commandId: approved ? 'outcome-command-1' : null,
    origin,
    expiredReason: status === 'EXPIRED' ? (settled.expiredReason ?? 'timeout') : null,
    failedReason: status === 'FAILED' ? (settled.failedReason ?? 'registerRejected') : null,
    observed: settled.observed ?? (status === 'VERIFIED' ? sameLine : null),
    timestamps: {
      queuedAt: AT,
      approvedAt: approved ? AT : null,
      closedAt: isTerminalRequestStatus(status) ? AT : null,
      updatedAt: AT,
    },
  });
}

/** The one line of the words, which must have exactly one. */
function only(words: OutcomeWords): OutcomeLine {
  expect(words.lines, 'the lines given').toHaveLength(1);
  const [line] = words.lines;
  if (line === undefined) throw new Error('No line was given.');
  return line;
}

/** How a line is queued: its priority, its coalescing key and the place of its key sentence. */
function shapeOf(line: OutcomeLine): Record<string, string | undefined> {
  return { priority: line.priority, coalesceKey: line.coalesceKey, place: line.place };
}

/**
 * The words of a line rendered from `view`, with its last sentence or without it. Speech is paused
 * as it is sent unless a test says otherwise, so that this sentence names its key; with speech on
 * it says what to say (`spoken`).
 */
function render(line: OutcomeLine, view: BasketView, keyed = true, paused = true): string {
  return line.render(keyed, () => view, paused);
}

/** The same line as it is sent while speech is on: its last sentence says what to say. */
function spoken(line: OutcomeLine, view: BasketView, keyed = true): string {
  return render(line, view, keyed, false);
}

/** A line whose last sentence names a key, with the words for it in place of that sentence. */
function inWords(words: string): string {
  return words.replace(STATUS_KEY, STATUS_WORDS).replace(REPEAT_KEY, REPEAT_WORDS);
}

/**
 * Fails unless the line gives `words` from every view, with and without its last sentence, and
 * with speech paused or on.
 */
function sameEverywhere(line: OutcomeLine, views: readonly BasketView[], words: string): void {
  for (const view of views) {
    for (const keyed of [true, false]) {
      for (const paused of [true, false]) {
        expect(
          render(line, view, keyed, paused),
          `keyed ${String(keyed)}, paused ${String(paused)}, from ${describeView(view)}`,
        ).toBe(words);
      }
    }
  }
}

function describeView(view: BasketView): string {
  return view.available ? `an available view, ${view.state}` : `a view that is ${view.reason}`;
}

function throwing(): never {
  throw new Error('The facade cannot be read.');
}

/* ------------------------------------------------------------------------------------------ *
 * Open requests
 * ------------------------------------------------------------------------------------------ */

describe('[T07][F06] the status of a request while it is open', () => {
  it('[T07][F06] QUEUED: one outcome line, with no coalescing key, for the status place, and the call stays; it says "Sending your request." from every view, with or without its key sentence', () => {
    const b = bench();
    const request = record(lineNow(b, COFFEE), 'setQuantity', 'QUEUED');
    b.controls.latest = () => request;
    const words = b.dialog.heard({ kind: 'requestStatus', request });
    expect(words.then, 'what the call does then').toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], SENDING);
  });

  it('[T07][F06] DELIVERED on a staffed call: that the request is on the cashier’s screen, also from a stale view; from a gap or with no bill, only that it was delivered', () => {
    const b = bench();
    const request = record(lineNow(b, COFFEE), 'setQuantity', 'DELIVERED');
    b.controls.latest = () => request;
    const words = b.dialog.heard({ kind: 'requestStatus', request });
    expect(words.then).toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(line, [billNow(b), STALE_VIEW], ON_SCREEN);
    sameEverywhere(line, [GAP_VIEW, NO_BILL], DELIVERED);
  });

  it('[T07][F06] DELIVERED in a solo demo: that the simulated cashier received it and is checking it, which names no key; from a gap or with no bill, only that it was delivered', () => {
    const b = bench('solo');
    const request = record(lineNow(b, COFFEE), 'setQuantity', 'DELIVERED');
    b.controls.latest = () => request;
    const line = only(b.dialog.heard({ kind: 'requestStatus', request }));
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(line, [billNow(b)], SOLO_RECEIVED);
    sameEverywhere(line, [GAP_VIEW, NO_BILL], DELIVERED);
  });

  it('[T07][F06] DISCUSS: "The cashier would like to check the item with you." from every view', () => {
    const b = bench();
    const request = record(lineNow(b, COFFEE), 'setQuantity', 'DISCUSS');
    b.controls.latest = () => request;
    const words = b.dialog.heard({ kind: 'requestStatus', request });
    expect(words.then).toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], DISCUSS);
  });

  it.each([
    { status: 'QUEUED', words: SENDING, moved: 'DELIVERED' },
    { status: 'DELIVERED', words: ON_SCREEN, moved: 'APPROVED_PENDING' },
    { status: 'DISCUSS', words: DISCUSS, moved: 'DECLINED' },
  ] as const)(
    '[T07][F06] a $status line is said only while the request still stands as $status when it is sent: not once the request is $moved, nor once a newer request is the latest; said when the request facade gives none or cannot be read',
    ({ status, words, moved }) => {
      const b = bench();
      const coffee = lineNow(b, COFFEE);
      const request = record(coffee, 'setQuantity', status);
      const line = only(b.dialog.heard({ kind: 'requestStatus', request }));
      const view = billNow(b);

      b.controls.latest = () => request;
      expect(render(line, view), 'while it still stands').toBe(words);
      b.controls.latest = () => null;
      expect(render(line, view), 'when the facade gives no request').toBe(words);
      b.controls.latest = throwing;
      expect(render(line, view), 'when the facade cannot be read').toBe(words);
      b.controls.latest = () => record(coffee, 'setQuantity', moved, { version: 2 });
      expect(render(line, view), `once the request is ${moved}`).toBe('');
      expect(render(line, view, false), `once the request is ${moved}, without a key`).toBe('');
      b.controls.latest = () =>
        record(lineNow(b, TEA), 'remove', status, { id: 'outcome-request-2' });
      expect(render(line, view), 'once a newer request is the latest').toBe('');
    },
  );

  it.each([
    {
      moved: 'approved',
      now: (_b, coffee) => record(coffee, 'setQuantity', 'APPROVED_PENDING', { version: 2 }),
    },
    {
      moved: 'to be checked with the shopper',
      now: (_b, coffee) => record(coffee, 'setQuantity', 'DISCUSS', { version: 2 }),
    },
    {
      moved: 'declined',
      now: (_b, coffee) => record(coffee, 'setQuantity', 'DECLINED', { version: 2 }),
    },
    {
      moved: 'withdrawn',
      now: (_b, coffee) => record(coffee, 'setQuantity', 'WITHDRAWN', { version: 2 }),
    },
    {
      moved: 'expired',
      now: (_b, coffee) =>
        record(coffee, 'setQuantity', 'EXPIRED', { version: 2, expiredReason: 'timeout' }),
    },
    {
      moved: 'closed as stale',
      now: (_b, coffee) => record(coffee, 'setQuantity', 'STALE', { version: 2 }),
    },
    {
      moved: 'verified',
      now: (_b, coffee) =>
        record(coffee, 'setQuantity', 'VERIFIED', { version: 2, origin: 'MANUAL' }),
    },
    {
      moved: 'uncertain',
      now: (_b, coffee) => record(coffee, 'setQuantity', 'UNCERTAIN', { version: 2 }),
    },
    {
      moved: 'failed',
      now: (_b, coffee) =>
        record(coffee, 'setQuantity', 'FAILED', { version: 2, failedReason: 'registerRejected' }),
    },
    {
      moved: 'no longer the latest, as a newer request is',
      now: (b) => record(lineNow(b, TEA), 'remove', 'DELIVERED', { id: 'outcome-request-2' }),
    },
  ] satisfies readonly {
    readonly moved: string;
    readonly now: (b: Bench, coffee: LineFacts) => Request;
  }[])(
    '[F06] solo demo, the line that the simulated cashier received the request: while the request still stands as DELIVERED as it is sent, or the request facade gives none or cannot be read, that it received the request and is checking it; once the request is $moved, only that it received the request, and nothing from a view that is not available; nothing once the lane has ended',
    ({ now }) => {
      const b = bench('solo');
      const coffee = lineNow(b, COFFEE);
      const delivered = record(coffee, 'setQuantity', 'DELIVERED');
      const line = only(b.dialog.heard({ kind: 'requestStatus', request: delivered }));
      const view = billNow(b);
      const before = SOLO_RECEIVED_BEFORE;

      for (const [when, latest] of [
        ['while it still stands', () => delivered],
        ['when the facade gives no request', () => null],
        ['when the facade cannot be read', throwing],
      ] as const) {
        b.controls.latest = latest;
        expect(render(line, view, true), `${when}, keyed`).toBe(SOLO_RECEIVED);
        expect(render(line, view, false), `${when}, not keyed`).toBe(SOLO_RECEIVED);
      }

      b.controls.latest = () => now(b, coffee);
      expect(render(line, view, true), 'once it has moved, keyed').toBe(before);
      expect(render(line, view, false), 'once it has moved, not keyed').toBe(before);
      for (const other of NOT_AVAILABLE) {
        for (const keyed of [true, false]) {
          expect(
            render(line, other, keyed),
            `once it has moved, keyed ${String(keyed)}, from ${describeView(other)}`,
          ).toBe('');
        }
      }

      b.controls.open = () => null;
      b.dialog.heard({ kind: 'laneEnded', reason: 'sessionEnded' });
      for (const [when, latest] of [
        ['standing', () => delivered],
        ['moved', () => now(b, coffee)],
      ] as const) {
        b.controls.latest = latest;
        expect(render(line, view, true), `once the lane has ended, ${when}`).toBe('');
        expect(render(line, view, false), `once the lane has ended, ${when}, without it`).toBe('');
      }
    },
  );
});

describe('[T07][F06] the receipt notice', () => {
  it('[T07][F06] five seconds in QUEUED with no receipt: one outcome line with no key and no place, and the call stays; that the register has not yet confirmed the request is on the cashier’s screen, from every view', () => {
    const b = bench();
    const queued = record(lineNow(b, COFFEE), 'setQuantity', 'QUEUED');
    b.controls.latest = () => queued;
    const words = b.dialog.heard({ kind: 'receiptOutstanding', requestId: queued.requestId });
    expect(words.then, 'what the call does then').toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome' });
    sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], RECEIPT_OUTSTANDING);
    b.controls.latest = () => null;
    expect(render(line, billNow(b)), 'when the facade gives no request').toBe(RECEIPT_OUTSTANDING);
    b.controls.latest = throwing;
    expect(render(line, billNow(b)), 'when the facade cannot be read').toBe(RECEIPT_OUTSTANDING);
  });

  it.each([
    { now: 'DELIVERED', settled: {} },
    { now: 'APPROVED_PENDING', settled: {} },
    { now: 'EXPIRED', settled: { expiredReason: 'timeout' } },
    { now: 'WITHDRAWN', settled: {} },
  ] as const)(
    '[T07][F06] the receipt notice is not said once the request is $now when the notice is sent',
    ({ now, settled }) => {
      const b = bench();
      const coffee = lineNow(b, COFFEE);
      const queued = record(coffee, 'setQuantity', 'QUEUED');
      b.controls.latest = () => queued;
      const line = only(
        b.dialog.heard({ kind: 'receiptOutstanding', requestId: queued.requestId }),
      );
      b.controls.latest = () => record(coffee, 'setQuantity', now, { ...settled, version: 2 });
      expect(render(line, billNow(b), true)).toBe('');
      expect(render(line, billNow(b), false)).toBe('');
    },
  );
});

describe('[T08][F07] approval, and a change the register has not confirmed', () => {
  it('[T08][F07] APPROVED_PENDING as a status: no line, and the call stays', () => {
    const b = bench();
    const request = record(lineNow(b, COFFEE), 'setQuantity', 'APPROVED_PENDING');
    b.controls.latest = () => request;
    expect(b.dialog.heard({ kind: 'requestStatus', request })).toEqual({ lines: [], then: 'stay' });
  });

  it('[T08][F07] two seconds in APPROVED_PENDING: one outcome line with no key and no place, "Approved. I’m waiting for the register.", while the request is still APPROVED_PENDING or the facade cannot say; nothing once it is VERIFIED, UNCERTAIN or FAILED', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const pending = record(coffee, 'setQuantity', 'APPROVED_PENDING');
    b.controls.latest = () => pending;
    const words = b.dialog.heard({ kind: 'approvedWaiting', requestId: pending.requestId });
    expect(words.then, 'what the call does then').toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome' });
    sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], APPROVED_WAITING);
    b.controls.latest = () => null;
    expect(render(line, billNow(b)), 'when the facade gives no request').toBe(APPROVED_WAITING);
    b.controls.latest = throwing;
    expect(render(line, billNow(b)), 'when the facade cannot be read').toBe(APPROVED_WAITING);
    for (const now of ['VERIFIED', 'UNCERTAIN', 'FAILED'] as const) {
      b.controls.latest = () => record(coffee, 'setQuantity', now, { version: 2 });
      expect(render(line, billNow(b)), `once the request is ${now}`).toBe('');
    }
  });

  it('[T08][F07] UNCERTAIN: one outcome line for the status place, and the call stays; "I can’t confirm the change yet. Please check with the cashier." from every view, with or without its key sentence; said again while the request is still UNCERTAIN, or while the request facade gives none or cannot be read; said again once the request has settled or a newer request is the latest, nothing; nothing once the lane has ended', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const uncertain = record(coffee, 'setQuantity', 'UNCERTAIN');
    b.controls.latest = () => uncertain;
    b.controls.open = () => uncertain;
    const words = b.dialog.heard({ kind: 'requestStatus', request: uncertain });
    expect(words.then).toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], UNCERTAIN);
    b.controls.latest = () => null;
    expect(render(line, billNow(b)), 'said again when the facade gives no request').toBe(UNCERTAIN);
    b.controls.latest = throwing;
    expect(render(line, billNow(b)), 'said again when the facade cannot be read').toBe(UNCERTAIN);
    b.controls.latest = () => record(coffee, 'setQuantity', 'VERIFIED', { version: 2 });
    expect(render(line, billNow(b), true), 'said again once the request has settled').toBe('');
    expect(render(line, billNow(b), false), 'said again once the request has settled').toBe('');
    b.controls.latest = () =>
      record(lineNow(b, TEA), 'remove', 'QUEUED', { id: 'outcome-request-2' });
    expect(render(line, billNow(b)), 'said again once a newer request is the latest').toBe('');

    b.controls.latest = () => uncertain;
    b.dialog.heard({ kind: 'laneEnded', reason: 'laneReset' });
    expect(render(line, billNow(b), true), 'once the lane has ended').toBe('');
    expect(render(line, billNow(b), false), 'once the lane has ended').toBe('');
  });

  it('[T08][F07] UNCERTAIN, and the request settled before the line is first sent, as when both arrive in one step: that first time, "I can’t confirm the change yet. Please check with the cashier." from every view, with or without its key sentence, so that the uncertain state is heard; said again after that, nothing; once the lane has ended, nothing, the first time included', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const uncertain = record(coffee, 'setQuantity', 'UNCERTAIN');
    b.controls.latest = () => record(coffee, 'setQuantity', 'VERIFIED', { version: 2 });
    b.controls.open = () => null;
    for (const view of [billNow(b), ...NOT_AVAILABLE]) {
      for (const keyed of [true, false]) {
        const line = only(b.dialog.heard({ kind: 'requestStatus', request: uncertain }));
        const from = `keyed ${String(keyed)}, from ${describeView(view)}`;
        expect(render(line, view, keyed), `the first time, ${from}`).toBe(UNCERTAIN);
        expect(render(line, view, keyed), `said again, ${from}`).toBe('');
        expect(render(line, view, !keyed), `said again the other way, ${from}`).toBe('');
      }
    }

    b.controls.latest = () => uncertain;
    const line = only(b.dialog.heard({ kind: 'requestStatus', request: uncertain }));
    b.dialog.heard({ kind: 'laneEnded', reason: 'laneReset' });
    expect(render(line, billNow(b), true), 'the first time, once the lane has ended').toBe('');
    expect(render(line, billNow(b), false), 'said again, once the lane has ended').toBe('');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Settled requests
 * ------------------------------------------------------------------------------------------ */

describe('[T08][T09][T10][F06] the outcome of a settled request', () => {
  it('[T08][F07] VERIFIED by the register’s command, coffee set to one: under the coalescing key of that write, "Your bill now shows one packet. Your current total is nine hundred rupees."; from a view that is not available, only that the register confirmed the request', () => {
    const b = bench();
    const before = lineNow(b, COFFEE);
    b.fakes.register.setQuantity(COFFEE, 1);
    const observed = observedNow(b, before);
    const request = record(before, 'setQuantity', 'VERIFIED', { origin: 'COMMAND', observed });
    b.controls.latest = () => request;
    const words = b.dialog.heard({ kind: 'requestStatus', request });
    expect(words.then).toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({
      priority: 'outcome',
      coalesceKey: lineChangeKey(before.lineId, observed.lineVersion),
      place: 'status',
    });
    sameEverywhere(
      line,
      [billNow(b)],
      'Your bill now shows one packet. Your current total is nine hundred rupees.',
    );
    sameEverywhere(line, NOT_AVAILABLE, CONFIRMED_NO_BILL);
  });

  it('[T09][F06] VERIFIED by a manual fix, coffee set to one by hand: exactly "Your bill already shows one.", under the coalescing key of that write', () => {
    const b = bench();
    const before = lineNow(b, COFFEE);
    b.fakes.register.setQuantity(COFFEE, 1);
    const observed = observedNow(b, before);
    const request = record(before, 'setQuantity', 'VERIFIED', { origin: 'MANUAL', observed });
    b.controls.latest = () => request;
    const line = only(b.dialog.heard({ kind: 'requestStatus', request }));
    expect(shapeOf(line)).toEqual({
      priority: 'outcome',
      coalesceKey: lineChangeKey(before.lineId, observed.lineVersion),
      place: 'status',
    });
    sameEverywhere(line, [billNow(b)], 'Your bill already shows one.');
    sameEverywhere(line, NOT_AVAILABLE, CONFIRMED_NO_BILL);
  });

  it('[F10] the line of a VERIFIED request, by the command or by hand, carries the time it was settled; the line of any other status carries none', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const settledAt = AT + 5_000;
    const lineOf = (status: RequestStatus, settled: Settled = {}): OutcomeLine => {
      // Only a review can be closed with no change.
      const kind = status === 'REVIEWED_NO_CHANGE' ? 'priceReview' : 'setQuantity';
      const request = record(coffee, kind, status, settled);
      const { closedAt, ...times } = request.timestamps;
      const timestamps = { ...times, closedAt: closedAt === null ? null : settledAt };
      const announced = { kind: 'requestStatus', request: { ...request, timestamps } } as const;
      return only(bench().dialog.heard(announced));
    };
    for (const origin of ['COMMAND', 'MANUAL'] as const) {
      expect(lineOf('VERIFIED', { origin }).verifiedAt, origin).toBe(settledAt);
    }
    for (const status of [
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'UNCERTAIN',
      'DECLINED',
      'REVIEWED_NO_CHANGE',
      'WITHDRAWN',
      'EXPIRED',
      'STALE',
      'FAILED',
    ] as const) {
      expect(lineOf(status), status).not.toHaveProperty('verifiedAt');
    }
  });

  it('[T10][F06] VERIFIED for a removal and a discount review, by the command and by hand, and for a price review: each worded from the bill as it is', () => {
    const removal = bench();
    const bread = lineNow(removal, BREAD);
    removal.fakes.register.setQuantity(BREAD, 0);
    const breadGone = observedNow(removal, bread);

    const discount = bench();
    discount.fakes.register.setQuantity(COFFEE, 1);
    const rice = lineNow(discount, RICE);
    discount.fakes.register.setDiscount(RICE, 4_000);
    const riceOffer = observedNow(discount, rice);

    const price = bench();
    const tea = lineNow(price, TEA);

    const cases = [
      {
        b: removal,
        request: record(bread, 'remove', 'VERIFIED', { origin: 'COMMAND', observed: breadGone }),
        words: 'Bread is no longer on your bill. Your current total is one thousand forty rupees.',
      },
      {
        b: removal,
        request: record(bread, 'remove', 'VERIFIED', { origin: 'MANUAL', observed: breadGone }),
        words: 'Bread was already removed from your bill.',
      },
      {
        b: discount,
        request: record(rice, 'discountReview', 'VERIFIED', {
          origin: 'COMMAND',
          observed: riceOffer,
        }),
        words:
          'Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees.',
      },
      {
        b: discount,
        request: record(rice, 'discountReview', 'VERIFIED', {
          origin: 'MANUAL',
          observed: riceOffer,
        }),
        words: 'Your bill already shows a discount of forty rupees on rice.',
      },
      {
        b: price,
        request: record(tea, 'priceReview', 'VERIFIED', { origin: 'MANUAL' }),
        words: 'The register confirmed your request.',
      },
    ];
    for (const { b, request, words } of cases) {
      b.controls.latest = () => request;
      const said = b.dialog.heard({ kind: 'requestStatus', request });
      expect(said.then).toBe('stay');
      const line = only(said);
      const { lineId, observed } = lineChange(request);
      if (observed === null) throw new Error('A verified request records the observed line.');
      expect(shapeOf(line)).toEqual({
        priority: 'outcome',
        coalesceKey: lineChangeKey(lineId, observed.lineVersion),
        place: 'status',
      });
      sameEverywhere(line, [billNow(b)], words);
      sameEverywhere(line, NOT_AVAILABLE, CONFIRMED_NO_BILL);
    }
  });

  it('[T10][F06] REVIEWED_NO_CHANGE for the rice offer: "No discount was added." only while the bill shows the discount the request was confirmed with; otherwise the discount the bill shows now, or that rice is no longer on the bill; with incomplete discounts or no view, that no change was made', () => {
    const unchanged = bench();
    const rice = lineNow(unchanged, RICE);
    const reviewed = record(rice, 'discountReview', 'REVIEWED_NO_CHANGE');
    const line = only(unchanged.dialog.heard({ kind: 'requestStatus', request: reviewed }));
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(
      line,
      [billNow(unchanged)],
      'The cashier reviewed the rice offer. No discount was added.',
    );
    sameEverywhere(line, NOT_AVAILABLE, 'The cashier reviewed the offer. No change was made.');

    unchanged.fakes.register.setDiscount(RICE, 4_000);
    sameEverywhere(
      line,
      [billNow(unchanged)],
      'The cashier reviewed the rice offer. The bill shows a discount of forty rupees on rice.',
    );

    const withOffer = bench();
    withOffer.fakes.register.setDiscount(RICE, 4_000);
    const offered = record(lineNow(withOffer, RICE), 'discountReview', 'REVIEWED_NO_CHANGE');
    const offerLine = only(withOffer.dialog.heard({ kind: 'requestStatus', request: offered }));
    sameEverywhere(
      offerLine,
      [billNow(withOffer)],
      'The cashier reviewed the rice offer. No discount was added.',
    );
    withOffer.fakes.register.setDiscount(RICE, 0);
    sameEverywhere(
      offerLine,
      [billNow(withOffer)],
      'The cashier reviewed the rice offer. The bill shows no discount on rice.',
    );
    withOffer.fakes.register.setQuantity(RICE, 0);
    sameEverywhere(
      offerLine,
      [billNow(withOffer)],
      'The cashier reviewed the rice offer. Rice is no longer on the bill.',
    );

    const incomplete = bench();
    const incompleteRice = record(
      lineNow(incomplete, RICE),
      'discountReview',
      'REVIEWED_NO_CHANGE',
    );
    const incompleteLine = only(
      incomplete.dialog.heard({ kind: 'requestStatus', request: incompleteRice }),
    );
    incomplete.fakes.register.setCompleteness({ prices: true, discounts: false });
    sameEverywhere(
      incompleteLine,
      [billNow(incomplete)],
      'The cashier reviewed the rice offer. No change was made.',
    );
  });

  it.each([
    {
      origin: 'COMMAND',
      gone: 'Bread is no longer on your bill. Your current total is one thousand forty rupees.',
      once: 'Bread was removed and added again. One loaf is on the register. Your current total is one thousand one hundred forty rupees.',
      twice:
        'Bread was removed and added again. Two loaves are on the register. Your current total is one thousand two hundred forty rupees.',
    },
    {
      origin: 'MANUAL',
      gone: 'Bread was already removed from your bill.',
      once: 'Bread was removed and added again. One loaf is on the register.',
      twice: 'Bread was removed and added again. Two loaves are on the register.',
    },
  ] as const)(
    '[T09][F07] a removal of bread VERIFIED ($origin), then bread scanned again, which is a different line: the line already given, and one given after the scan, say that bread was removed and added again, with its quantity as they are sent, under the coalescing key of the removal’s write and not of the scan (EC-RACE-06)',
    ({ origin, gone, once, twice }) => {
      const b = bench();
      const bread = lineNow(b, BREAD);
      b.fakes.register.setQuantity(BREAD, 0);
      const observed = observedNow(b, bread);
      const request = record(bread, 'remove', 'VERIFIED', { origin, observed });
      b.controls.latest = () => request;
      const before = only(b.dialog.heard({ kind: 'requestStatus', request }));
      sameEverywhere(before, [billNow(b)], gone);

      expect(b.fakes.register.scan(BREAD).lineId, 'the new line').not.toBe(bread.lineId);
      const after = only(b.dialog.heard({ kind: 'requestStatus', request }));
      for (const line of [before, after]) {
        expect(shapeOf(line)).toEqual({
          priority: 'outcome',
          coalesceKey: lineChangeKey(bread.lineId, observed.lineVersion),
          place: 'status',
        });
        sameEverywhere(line, [billNow(b)], once);
        sameEverywhere(line, NOT_AVAILABLE, CONFIRMED_NO_BILL);
      }
      b.fakes.register.scan(BREAD);
      for (const line of [before, after]) sameEverywhere(line, [billNow(b)], twice);
    },
  );

  it('[T10][F06] DECLINED, WITHDRAWN and REVIEWED_NO_CHANGE for rice, then rice removed and scanned again with the offer applied: which happened, then that rice was removed and added again and its quantity, with nothing of the discount; with incomplete discounts, the review says only that no change was made', () => {
    const b = bench();
    const rice = lineNow(b, RICE);
    const lines = (['DECLINED', 'WITHDRAWN', 'REVIEWED_NO_CHANGE'] as const).map((status) =>
      only(
        b.dialog.heard({
          kind: 'requestStatus',
          request: record(rice, 'discountReview', status),
        }),
      ),
    );
    b.fakes.register.setQuantity(RICE, 0);
    b.fakes.register.scan(RICE);
    b.fakes.register.setDiscount(RICE, 4_000);
    const again = 'Rice was removed and added again. One bag is on the register.';
    expect(lines.map((line) => render(line, billNow(b)))).toEqual([
      `The cashier declined your request for rice. ${again}`,
      `You withdrew your request for rice. ${again}`,
      `The cashier reviewed the rice offer. ${again}`,
    ]);
    b.fakes.register.setCompleteness({ prices: true, discounts: false });
    expect(lines.map((line) => render(line, billNow(b)))).toEqual([
      `The cashier declined your request for rice. ${again}`,
      `You withdrew your request for rice. ${again}`,
      'The cashier reviewed the rice offer. No change was made.',
    ]);
  });

  it('[T10][F06] REVIEWED_NO_CHANGE for the price of tea: reviewed with no change, then the unit price from the bill; with no view, without the price', () => {
    const b = bench();
    const request = record(lineNow(b, TEA), 'priceReview', 'REVIEWED_NO_CHANGE');
    const line = only(b.dialog.heard({ kind: 'requestStatus', request }));
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(
      line,
      [billNow(b)],
      'The cashier reviewed the price of tea and made no change. The unit price of tea is one hundred sixty rupees, for one box.',
    );
    sameEverywhere(line, NOT_AVAILABLE, 'The cashier reviewed the price and made no change.');
  });

  it('[T10][F06] DECLINED and WITHDRAWN: each says which happened, and the quantity only from a view that is available; the declined, withdrawn, reviewed and verified outcomes are worded differently', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const declined = only(
      b.dialog.heard({
        kind: 'requestStatus',
        request: record(coffee, 'setQuantity', 'DECLINED'),
      }),
    );
    const withdrawn = only(
      b.dialog.heard({
        kind: 'requestStatus',
        request: record(coffee, 'setQuantity', 'WITHDRAWN', { id: 'outcome-request-2' }),
      }),
    );
    expect(shapeOf(declined)).toEqual({ priority: 'outcome', place: 'status' });
    expect(shapeOf(withdrawn)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(
      declined,
      [billNow(b)],
      'The cashier declined your request for instant coffee. Two packets are on the register.',
    );
    sameEverywhere(declined, NOT_AVAILABLE, 'The cashier declined your request.');
    sameEverywhere(
      withdrawn,
      [billNow(b)],
      'You withdrew your request for instant coffee. Two packets are on the register.',
    );
    sameEverywhere(withdrawn, NOT_AVAILABLE, 'You withdrew your request.');

    const reviewed = only(
      b.dialog.heard({
        kind: 'requestStatus',
        request: record(lineNow(b, TEA), 'priceReview', 'REVIEWED_NO_CHANGE', {
          id: 'outcome-request-3',
        }),
      }),
    );
    const verified = only(
      b.dialog.heard({
        kind: 'requestStatus',
        request: record(coffee, 'setQuantity', 'VERIFIED', {
          id: 'outcome-request-4',
          origin: 'MANUAL',
        }),
      }),
    );
    const outcomes = [declined, withdrawn, reviewed, verified].map((line) =>
      render(line, billNow(b)),
    );
    expect(new Set(outcomes).size, 'distinct outcomes').toBe(4);
  });

  it('[T09][F06] STALE: under the coalescing key of the write that changed the line; the offer of a new request while the call is paired with an open basket, and not once the basket is closed or the call has no bill', () => {
    const b = bench();
    const before = lineNow(b, COFFEE);
    b.fakes.register.setQuantity(COFFEE, 3);
    const observed = observedNow(b, before);
    const request = record(before, 'setQuantity', 'STALE', { observed });
    const words = b.dialog.heard({ kind: 'requestStatus', request });
    expect(words.then).toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({
      priority: 'outcome',
      coalesceKey: lineChangeKey(before.lineId, observed.lineVersion),
      place: 'status',
    });
    sameEverywhere(
      line,
      [billNow(b)],
      'Your request for instant coffee was closed, because the item changed on the bill. You can make a new request.',
    );
    sameEverywhere(
      line,
      [STALE_VIEW, GAP_VIEW],
      'Your request was closed, because the item changed on the bill. You can make a new request.',
    );
    sameEverywhere(
      line,
      [NO_BILL],
      'Your request was closed, because the item changed on the bill.',
    );
    b.fakes.register.setState('CLOSED');
    sameEverywhere(
      line,
      [billNow(b)],
      'Your request for instant coffee was closed, because the item changed on the bill.',
    );
  });

  it('[T11][F06] EXPIRED: after the timeout, why, with the offer of a new request while paired; once the lane has ended, the reset or the cancellation, with no item and no offer, also from a view that is still available', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const timedOut = record(coffee, 'setQuantity', 'EXPIRED', { expiredReason: 'timeout' });
    const line = only(b.dialog.heard({ kind: 'requestStatus', request: timedOut }));
    expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
    sameEverywhere(
      line,
      [billNow(b)],
      'Your request for instant coffee expired before the cashier acted on it. You can make a new request.',
    );
    sameEverywhere(
      line,
      [STALE_VIEW, GAP_VIEW],
      'Your request expired before the cashier acted on it. You can make a new request.',
    );
    sameEverywhere(line, [NO_BILL], 'Your request expired before the cashier acted on it.');

    for (const { reason, words } of [
      {
        reason: 'laneReset',
        words: 'Your request was cancelled, because the checkout was reset.',
      },
      {
        reason: 'laneCancelled',
        words: 'Your request was cancelled, because the checkout was cancelled.',
      },
    ] as const) {
      const ended = bench();
      ended.controls.open = () => null;
      ended.dialog.heard({ kind: 'laneEnded', reason });
      const expired = record(lineNow(ended, COFFEE), 'setQuantity', 'EXPIRED', {
        expiredReason: reason,
      });
      const after = only(ended.dialog.heard({ kind: 'requestStatus', request: expired }));
      expect(shapeOf(after)).toEqual({ priority: 'outcome', place: 'status' });
      sameEverywhere(after, [billNow(ended), ...NOT_AVAILABLE], words);
    }
  });

  it.each([
    {
      reason: 'quantityOutOfRange',
      sku: COFFEE,
      kind: 'setQuantity',
      named:
        'The register could not make the change to instant coffee, because the quantity was out of range.',
      unnamed: 'The register could not make the change, because the quantity was out of range.',
    },
    {
      reason: 'offerNotApplicable',
      sku: RICE,
      kind: 'discountReview',
      named: 'The offer could not be applied to rice.',
      unnamed: 'The offer could not be applied.',
    },
    {
      reason: 'registerRejected',
      sku: COFFEE,
      kind: 'setQuantity',
      named: 'The register rejected the change to instant coffee.',
      unnamed: 'The register rejected the change.',
    },
  ] as const)(
    '[T09][F06] FAILED as $reason: why, naming the item, with the offer of a new request while paired; without the item from a view that is not available, and without the offer once the call has no bill',
    ({ reason, sku, kind, named, unnamed }) => {
      const b = bench();
      const request = record(lineNow(b, sku), kind, 'FAILED', { failedReason: reason });
      const said = b.dialog.heard({ kind: 'requestStatus', request });
      expect(said.then).toBe('stay');
      const line = only(said);
      expect(shapeOf(line)).toEqual({ priority: 'outcome', place: 'status' });
      sameEverywhere(line, [billNow(b)], `${named} ${NEW_REQUEST}`);
      sameEverywhere(line, [STALE_VIEW, GAP_VIEW], `${unnamed} ${NEW_REQUEST}`);
      sameEverywhere(line, [NO_BILL], unnamed);
    },
  );

  it('[T09][F06] FAILED because the checkout is closed: why, and no offer of a new request, as the basket is closed', () => {
    const b = bench();
    const request = record(lineNow(b, COFFEE), 'setQuantity', 'FAILED', {
      failedReason: 'basketClosed',
    });
    const line = only(b.dialog.heard({ kind: 'requestStatus', request }));
    b.fakes.register.setState('CLOSED');
    sameEverywhere(
      line,
      [billNow(b)],
      'The register could not make the change to instant coffee, because the checkout is closed.',
    );
    sameEverywhere(
      line,
      [NO_BILL],
      'The register could not make the change, because the checkout is closed.',
    );
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Ready, End and the review total
 * ------------------------------------------------------------------------------------------ */

describe('[T11][F06] Ready, End and the review total', () => {
  it.each(['ready', 'end'] as const)(
    '[T11][F06] %s refused for an open request: one outcome line with no coalescing key, for the linked call, where 6 gives the status, and the call stays',
    (action) => {
      const b = bench();
      const open = record(lineNow(b, RICE), 'discountReview', 'DELIVERED');
      b.controls.latest = () => open;
      b.controls.open = () => open;
      const words = b.dialog.heard({ kind: 'closeBlocked', requestId: open.requestId, action });
      expect(words.then, 'what the call does then').toBe('stay');
      expect(shapeOf(only(words))).toEqual({ priority: 'outcome', place: 'linked' });
    },
  );

  it.each([
    { action: 'ready', scanning: READY_BLOCKED_RICE, scanningUnnamed: READY_BLOCKED },
    { action: 'end', scanning: END_BLOCKED_RICE, scanningUnnamed: END_BLOCKED },
  ] as const)(
    '[T11][F06] $action refused for an open request, worded from the view as the line is sent: that the basket cannot be marked ready yet only for Ready while the basket is scanning; otherwise that the checkout cannot be finished yet, which stays true while a request is open: for End, for Ready while the basket is ready, as when the request was sent after Ready, or closed, and from a view that is not available; naming the request’s item from the view, with "Press 6 for its status." only when its key sentence is said; no item from a view that is not available, nor when the request facade gives no request or cannot be read; nothing once the request has closed',
    ({ action, scanning, scanningUnnamed }) => {
      const b = bench();
      const rice = lineNow(b, RICE);
      const open = record(rice, 'discountReview', 'DELIVERED');
      b.controls.latest = () => open;
      b.controls.open = () => open;
      const line = only(
        b.dialog.heard({ kind: 'closeBlocked', requestId: open.requestId, action }),
      );
      const scanningView = billNow(b);
      b.fakes.register.setState('READY');
      const readyView = billNow(b);
      b.fakes.register.setState('CLOSED');
      const closedView = billNow(b);

      for (const [view, named] of [
        [scanningView, scanning],
        [readyView, END_BLOCKED_RICE],
        [closedView, END_BLOCKED_RICE],
      ] as const) {
        expect(render(line, view, true), describeView(view)).toBe(named);
        expect(render(line, view, false), describeView(view)).toBe(withoutKey(named, STATUS_KEY));
        // With speech on, the last sentence says what to ask, and names no key.
        expect(spoken(line, view, true), describeView(view)).toBe(inWords(named));
        expect(spoken(line, view, true), describeView(view)).toMatch(
          / You can ask for its status\.$/,
        );
        expect(spoken(line, view, false), describeView(view)).toBe(withoutKey(named, STATUS_KEY));
      }
      for (const view of NOT_AVAILABLE) {
        expect(render(line, view, true), describeView(view)).toBe(END_BLOCKED);
        expect(render(line, view, false), describeView(view)).toBe(
          withoutKey(END_BLOCKED, STATUS_KEY),
        );
        expect(spoken(line, view, true), describeView(view)).toBe(inWords(END_BLOCKED));
        expect(spoken(line, view, false), describeView(view)).toBe(
          withoutKey(END_BLOCKED, STATUS_KEY),
        );
      }

      b.controls.open = () => null;
      for (const [when, latest] of [
        ['when the facade gives no request', () => null],
        ['when the facade cannot be read', throwing],
      ] as const) {
        b.controls.latest = latest;
        expect(render(line, scanningView), `${when}, ${describeView(scanningView)}`).toBe(
          scanningUnnamed,
        );
        expect(render(line, readyView), `${when}, ${describeView(readyView)}`).toBe(END_BLOCKED);
      }
      b.controls.latest = () => record(rice, 'discountReview', 'DECLINED', { version: 2 });
      for (const view of [scanningView, readyView, ...NOT_AVAILABLE]) {
        for (const keyed of [true, false]) {
          for (const paused of [true, false]) {
            expect(
              render(line, view, keyed, paused),
              `once the request has closed, keyed ${String(keyed)}, from ${describeView(view)}`,
            ).toBe('');
          }
        }
      }
    },
  );

  it('[T11][F06] Ready: one answer line for the linked call, and the call stays; the review total from the view as it is sent, with "Press 7 to hear it again." only when its key sentence is said; once the basket is scanning again, that it is no longer marked ready, with the total now; once it is closed, the total alone', () => {
    const b = bench();
    b.fakes.register.setQuantity(COFFEE, 1);
    b.fakes.register.setDiscount(RICE, 4_000);
    b.fakes.register.setState('READY');
    const words = b.dialog.heard({ kind: 'basketReady' });
    expect(words.then, 'what the call does then').toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'answer', place: 'linked' });
    expect(render(line, billNow(b), true)).toBe(READY_860);
    expect(render(line, billNow(b), false)).toBe(withoutKey(READY_860, REPEAT_KEY));
    // With speech on, the last sentence says what to say, and names no key.
    expect(spoken(line, billNow(b), true)).toBe(inWords(READY_860));
    expect(spoken(line, billNow(b), true)).toMatch(/ Say repeat to hear it again\.$/);
    expect(spoken(line, billNow(b), false)).toBe(withoutKey(READY_860, REPEAT_KEY));

    b.fakes.register.scan(BREAD);
    b.fakes.register.setState('SCANNING');
    expect(render(line, billNow(b), true)).toBe(NO_LONGER_READY_960);
    expect(render(line, billNow(b), false)).toBe(withoutKey(NO_LONGER_READY_960, REPEAT_KEY));
    expect(spoken(line, billNow(b), true)).toBe(inWords(NO_LONGER_READY_960));
    expect(spoken(line, billNow(b), false)).toBe(withoutKey(NO_LONGER_READY_960, REPEAT_KEY));

    const closed = bench();
    closed.fakes.register.setQuantity(COFFEE, 1);
    closed.fakes.register.setDiscount(RICE, 4_000);
    closed.fakes.register.setState('READY');
    const closing = only(closed.dialog.heard({ kind: 'basketReady' }));
    closed.fakes.register.setState('CLOSED');
    sameEverywhere(closing, [billNow(closed)], TOTAL_860);
  });

  it('[T11][F06] Ready while the view is not available: that the basket was marked ready, and why the total is unavailable, with no amount; incomplete prices or discounts: the total is unavailable, saying why', () => {
    const b = bench();
    b.fakes.register.setState('READY');
    const line = only(b.dialog.heard({ kind: 'basketReady' }));
    for (const [view, words] of [
      [STALE_VIEW, READY_STALE],
      [GAP_VIEW, READY_GAP],
      [NO_BILL, READY_NO_BILL],
    ] as const) {
      expect(render(line, view, true), describeView(view)).toBe(words);
      expect(render(line, view, false), describeView(view)).toBe(withoutKey(words, REPEAT_KEY));
      expect(spoken(line, view, true), describeView(view)).toBe(inWords(words));
      expect(spoken(line, view, false), describeView(view)).toBe(withoutKey(words, REPEAT_KEY));
    }
    b.fakes.register.setCompleteness({ prices: false, discounts: true });
    expect(render(line, billNow(b), true)).toBe(READY_PRICES_INCOMPLETE);
    expect(render(line, billNow(b), false)).toBe(withoutKey(READY_PRICES_INCOMPLETE, REPEAT_KEY));
    b.fakes.register.setCompleteness({ prices: true, discounts: false });
    expect(render(line, billNow(b), true)).toBe(READY_DISCOUNTS_INCOMPLETE);
    expect(render(line, billNow(b), false)).toBe(
      withoutKey(READY_DISCOUNTS_INCOMPLETE, REPEAT_KEY),
    );
  });

  it('[T11][T14][F06] the review total once the lane has ended: said without "Press 7 to hear it again.", with or without its key sentence, as 7 does nothing once the call ends; otherwise worded as before, from the view as the line is sent', () => {
    const b = bench();
    b.fakes.register.setQuantity(COFFEE, 1);
    b.fakes.register.setDiscount(RICE, 4_000);
    b.fakes.register.setState('READY');
    const line = only(b.dialog.heard({ kind: 'basketReady' }));
    const ready = billNow(b);
    b.controls.open = () => null;
    b.dialog.heard({ kind: 'laneEnded', reason: 'laneReset' });
    for (const [view, words] of [
      [ready, READY_860],
      [STALE_VIEW, READY_STALE],
      [GAP_VIEW, READY_GAP],
      [NO_BILL, READY_NO_BILL],
    ] as const) {
      sameEverywhere(line, [view], withoutKey(words, REPEAT_KEY));
    }
  });

  it('[T11][F06] the review total still to be said once the checkout has completed, from a view that cannot be read: said without "Press 7 to hear it again.", with or without its key sentence, as the call ends after the closing words; from the closed basket, the total alone', () => {
    const b = bench();
    b.fakes.register.setQuantity(COFFEE, 1);
    b.fakes.register.setDiscount(RICE, 4_000);
    b.fakes.register.setState('READY');
    const line = only(b.dialog.heard({ kind: 'basketReady' }));
    b.fakes.register.setState('CLOSED');
    b.dialog.heard({ kind: 'checkoutCompleted' });
    for (const [view, words] of [
      [STALE_VIEW, READY_STALE],
      [GAP_VIEW, READY_GAP],
      [NO_BILL, READY_NO_BILL],
    ] as const) {
      sameEverywhere(line, [view], withoutKey(words, REPEAT_KEY));
    }
    sameEverywhere(line, [billNow(b)], TOTAL_860);
  });

  describe('[F03][F06] Ready on a call that reads its bill', () => {
    const COUNTED_1140 =
      'Your basket is marked ready for checkout. Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees.';
    const EVERY_ITEM = ' Shall I read every item?';

    interface Sending {
      readonly keyed?: boolean;
      readonly paused?: boolean;
      /** Whether a yes said next would be taken up. */
      readonly mayAsk?: boolean;
    }

    function onReadingCall(line: OutcomeLine, view: BasketView, sending: Sending = {}): string {
      const { keyed = true, paused = false, mayAsk = true } = sending;
      return line.render(
        keyed,
        () => view,
        paused,
        () => mayAsk,
      );
    }

    const statedNow = (line: OutcomeLine): readonly unknown[] => line.states?.() ?? [];

    function readyLine(b: Bench): OutcomeLine {
      b.fakes.register.setState('READY');
      return only(b.dialog.heard({ kind: 'basketReady' }));
    }

    it('[F03][F06] how many items and units, the total, and the offer to read every item; it states the total, and each quantity without its item, so that no item counts as told', () => {
      const b = bench();
      const line = readyLine(b);
      const view = billNow(b);
      expect(line.offersItems).toBe(true);
      expect(onReadingCall(line, view)).toBe(`${COUNTED_1140}${EVERY_ITEM}`);
      expect(statedNow(line)).toEqual([
        ...[COFFEE, RICE, BREAD, TEA].map((sku) => ({
          field: 'quantity',
          lineId: lineNow(b, sku).lineId,
          unnamed: true,
        })),
        { field: 'total' },
      ]);
    });

    it('[F03][F06] while every item is read it rests on the line prices too, by the setting each time it is rendered, and its words are the same', () => {
      const b = bench();
      const line = readyLine(b);
      const pricesStated = (everyItem: boolean): readonly unknown[] => {
        const words = line.render(
          true,
          () => billNow(b),
          false,
          () => true,
          everyItem,
        );
        expect(words).toBe(`${COUNTED_1140}${EVERY_ITEM}`);
        return (line.states?.() ?? []).filter(({ field }) => field === 'linePrice');
      };
      const prices = [COFFEE, RICE, BREAD, TEA].map((sku) => ({
        field: 'linePrice',
        lineId: lineNow(b, sku).lineId,
        unnamed: true,
      }));
      expect(pricesStated(false)).toEqual([]);
      expect(pricesStated(true)).toEqual(prices);
      expect(pricesStated(false)).toEqual([]);
    });

    it('[F03][F06] what was taken off is told between them, and an item that came back is not', () => {
      const b = bench();
      b.fakes.register.setQuantity(BREAD, 0);
      b.fakes.register.setQuantity(TEA, 0);
      b.fakes.register.scan(TEA);
      const words = onReadingCall(readyLine(b), billNow(b));
      expect(words).toMatch(/^Your basket is marked ready for checkout\. Three different items /u);
      expect(words).toMatch(/[Bb]read.* Your current total is one thousand forty rupees\./u);
      expect(words).not.toMatch(/tea/iu);
      expect(words.endsWith(EVERY_ITEM)).toBe(true);
    });

    it('[F03][F06] where a yes would not be taken up: the key that says it again; without its last sentence, neither', () => {
      const b = bench();
      const line = readyLine(b);
      const view = billNow(b);
      for (const paused of [true, false]) {
        expect(onReadingCall(line, view, { paused, mayAsk: false })).toBe(
          `${COUNTED_1140}${REPEAT_KEY}`,
        );
        for (const mayAsk of [true, false]) {
          expect(onReadingCall(line, view, { keyed: false, paused, mayAsk })).toBe(COUNTED_1140);
        }
      }
    });

    it('[F03][F06] whether it may ask is asked once the view was read, as reading it can end what waits for a yes', () => {
      const b = bench();
      const line = readyLine(b);
      const order: string[] = [];
      line.render(
        true,
        () => {
          order.push('view');
          return billNow(b);
        },
        false,
        () => {
          order.push('mayAsk');
          return true;
        },
      );
      expect(order).toEqual(['view', 'mayAsk']);
    });

    it('[F03][F06] scanned again since: that it is no longer marked ready, with the total now, and the offer', () => {
      const b = bench();
      const line = readyLine(b);
      b.fakes.register.setQuantity(COFFEE, 1);
      b.fakes.register.setState('SCANNING');
      expect(onReadingCall(line, billNow(b))).toBe(
        `Your basket is no longer marked ready. Your current total is nine hundred rupees.${EVERY_ITEM}`,
      );
    });

    it('[T13][F03][F06] from a view that is not available nothing can be read out: why the total is unavailable, and how to hear it again', () => {
      const b = bench();
      const line = readyLine(b);
      for (const [view, words] of [
        [STALE_VIEW, READY_STALE],
        [GAP_VIEW, READY_GAP],
        [NO_BILL, READY_NO_BILL],
      ] as const) {
        expect(onReadingCall(line, view), describeView(view)).toBe(inWords(words));
        expect(statedNow(line), describeView(view)).toEqual([]);
        expect(onReadingCall(line, view, { paused: true, mayAsk: false })).toBe(words);
        expect(onReadingCall(line, view, { keyed: false })).toBe(withoutKey(words, REPEAT_KEY));
      }
    });

    it('[F03][F06] with everything taken off there is nothing to read out: how to hear it again', () => {
      const b = bench();
      for (const sku of [COFFEE, RICE, BREAD, TEA]) b.fakes.register.setQuantity(sku, 0);
      const words = onReadingCall(readyLine(b), billNow(b));
      expect(words).toMatch(/^Your basket is marked ready for checkout\. .*Say repeat/u);
      expect(words).not.toContain('Shall I');
    });

    it('[T11][T14][F03][F06] once the lane or the checkout has ended: no offer and no key, as the call ends', () => {
      const ends: readonly OutcomeAnnouncement[] = [
        { kind: 'laneEnded', reason: 'laneReset' },
        { kind: 'checkoutCompleted' },
      ];
      for (const end of ends) {
        const b = bench();
        const line = readyLine(b);
        const ready = billNow(b);
        b.controls.open = () => null;
        b.dialog.heard(end);
        expect(onReadingCall(line, ready), end.kind).toBe(COUNTED_1140);
        expect(onReadingCall(line, STALE_VIEW), end.kind).toBe(withoutKey(READY_STALE, REPEAT_KEY));
      }
    });

    it('[F03][F06] no other line of the dialog offers to read the items', () => {
      const b = bench();
      const open = record(lineNow(b, RICE), 'discountReview', 'DELIVERED');
      b.controls.latest = () => open;
      const others: readonly OutcomeAnnouncement[] = [
        { kind: 'requestStatus', request: open },
        { kind: 'receiptOutstanding', requestId: open.requestId },
        { kind: 'approvedWaiting', requestId: open.requestId },
        { kind: 'closeBlocked', requestId: open.requestId, action: 'ready' },
        { kind: 'reviewWithdrawn' },
        { kind: 'checkoutCompleted' },
        { kind: 'laneEnded', reason: 'laneReset' },
      ];
      for (const announcement of others) {
        for (const line of b.dialog.heard(announcement).lines) {
          expect(line.offersItems, announcement.kind).toBeUndefined();
        }
      }
    });
  });

  it('[T11][F06] an edit after Ready: one outcome line with no key and no place, and the call stays: the earlier review total no longer stands, then the total now; no amount from a view that is not available', () => {
    const b = bench();
    b.fakes.register.setQuantity(COFFEE, 1);
    b.fakes.register.setDiscount(RICE, 4_000);
    b.fakes.register.setState('READY');
    b.fakes.register.scan(BREAD);
    b.fakes.register.setState('SCANNING');
    const words = b.dialog.heard({ kind: 'reviewWithdrawn' });
    expect(words.then, 'what the call does then').toBe('stay');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'outcome' });
    sameEverywhere(line, [billNow(b)], WITHDRAWN_960);
    sameEverywhere(line, [STALE_VIEW], WITHDRAWN_STALE);
    sameEverywhere(line, [GAP_VIEW], WITHDRAWN_GAP);
    sameEverywhere(line, [NO_BILL], WITHDRAWN_NO_BILL);
  });

  /** A ready basket edited: the line that the earlier review total no longer stands, not yet sent. */
  function withdrawnBy(b: Bench, edit: (b: Bench) => void): OutcomeLine {
    b.fakes.register.setState('READY');
    edit(b);
    b.fakes.register.setState('SCANNING');
    return only(b.dialog.heard({ kind: 'reviewWithdrawn' }));
  }

  /** The line for the status of a request. */
  function statusLine(b: Bench, request: Request): OutcomeLine {
    return only(b.dialog.heard({ kind: 'requestStatus', request }));
  }

  const TOTAL = { field: 'total' };

  it.each([
    {
      named: 'coffee set to one',
      sku: COFFEE,
      kind: 'setQuantity',
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      outcome: 'Your bill now shows one packet. Your current total is nine hundred rupees.',
      alone: WITHDRAWN_900,
    },
    {
      named: 'bread removed',
      sku: BREAD,
      kind: 'remove',
      edit: (b: Bench) => b.fakes.register.setQuantity(BREAD, 0),
      outcome: 'Bread is no longer on your bill. Your current total is one thousand forty rupees.',
      alone:
        'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand forty rupees.',
    },
    {
      named: 'the rice offer applied',
      sku: RICE,
      kind: 'discountReview',
      edit: (b: Bench) => b.fakes.register.setDiscount(RICE, 4_000),
      outcome:
        'Your bill now shows a discount of forty rupees on rice. Your current total is one thousand one hundred rupees.',
      alone:
        'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand one hundred rupees.',
    },
  ] as const)(
    '[T11][F06] a request applied on a ready basket, $named: that the earlier review total no longer stands is said and states nothing of the total while the outcome, which gives it, is still to come; each line is queued as ever; said again before the outcome, the same; said again after it, with the total, which it then states',
    ({ sku, kind, edit, outcome, alone }) => {
      const b = bench();
      const before = lineNow(b, sku);
      const withdrawn = withdrawnBy(b, edit);
      const observed = observedNow(b, before);
      const status = statusLine(b, record(before, kind, 'VERIFIED', { observed }));
      expect(shapeOf(withdrawn)).toEqual({ priority: 'outcome' });
      expect(shapeOf(status)).toEqual({
        priority: 'outcome',
        coalesceKey: lineChangeKey(before.lineId, observed.lineVersion),
        place: 'status',
      });
      expect(withdrawn.states?.(), 'before it is worded').toEqual([]);
      for (const keyed of [true, false]) {
        expect(render(withdrawn, billNow(b), keyed)).toBe(WITHDRAWN_ALONE);
        expect(withdrawn.states?.(), 'said without the total').toEqual([]);
      }
      expect(render(status, billNow(b))).toBe(outcome);
      expect(status.states?.()).toContainEqual(TOTAL);
      expect(render(withdrawn, billNow(b)), 'said again after the outcome').toBe(alone);
      expect(withdrawn.states?.(), 'said with the total').toEqual([TOTAL]);
    },
  );

  it.each([
    {
      named: 'made by hand, whose words give no total',
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      request: (b: Bench, coffee: LineFacts) =>
        record(coffee, 'setQuantity', 'VERIFIED', {
          origin: 'MANUAL',
          observed: observedNow(b, coffee),
        }),
      words: WITHDRAWN_900,
    },
    {
      named: 'closed as the item changed some other way',
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      request: (b: Bench, coffee: LineFacts) =>
        record(coffee, 'setQuantity', 'STALE', { observed: observedNow(b, coffee) }),
      words: WITHDRAWN_900,
    },
    ...(['DECLINED', 'WITHDRAWN', 'EXPIRED', 'FAILED', 'UNCERTAIN'] as const).map((status) => ({
      named: status,
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      request: (_b: Bench, coffee: LineFacts) => record(coffee, 'setQuantity', status),
      words: WITHDRAWN_900,
    })),
    {
      named: 'reviewed with no change',
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      request: (b: Bench) => record(lineNow(b, RICE), 'discountReview', 'REVIEWED_NO_CHANGE'),
      words: WITHDRAWN_900,
    },
    {
      named: 'verified for a discount the bill does not show',
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      request: (b: Bench) => record(lineNow(b, RICE), 'discountReview', 'VERIFIED'),
      words: WITHDRAWN_900,
    },
    {
      named: 'verified for a line the bill does not hold',
      edit: (b: Bench) => b.fakes.register.setQuantity(COFFEE, 1),
      request: (_b: Bench, coffee: LineFacts) =>
        record({ ...coffee, lineId: 'no-such-line' as LineFacts['lineId'] }, 'remove', 'VERIFIED'),
      words: WITHDRAWN_900,
    },
  ])(
    '[T11][F06] an edit after Ready with a request $named after it: that the earlier review total no longer stands is said with the total, which it states, and the request’s line gives none',
    ({ edit, request, words }) => {
      const b = bench();
      const coffee = lineNow(b, COFFEE);
      const withdrawn = withdrawnBy(b, edit);
      const status = statusLine(b, request(b, coffee));
      expect(render(withdrawn, billNow(b))).toBe(words);
      expect(withdrawn.states?.()).toEqual([TOTAL]);
      expect(render(status, billNow(b))).not.toContain('total');
    },
  );

  it('[T11][F06] a request applied on a ready basket, and the total cannot be given as the first line is sent: the line says why, states nothing, and is not cut short; with the total back before the outcome is sent, it leaves the total to the outcome', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const withdrawn = withdrawnBy(b, () => b.fakes.register.setQuantity(COFFEE, 1));
    statusLine(b, record(coffee, 'setQuantity', 'VERIFIED', { observed: observedNow(b, coffee) }));
    for (const [view, words] of [
      [STALE_VIEW, WITHDRAWN_STALE],
      [GAP_VIEW, WITHDRAWN_GAP],
      [NO_BILL, WITHDRAWN_NO_BILL],
    ] as const) {
      expect(render(withdrawn, view), describeView(view)).toBe(words);
      expect(withdrawn.states?.(), describeView(view)).toEqual([]);
    }
    b.fakes.register.setCompleteness({ prices: false, discounts: true });
    expect(render(withdrawn, billNow(b))).toBe(WITHDRAWN_PRICES_INCOMPLETE);
    expect(withdrawn.states?.()).toEqual([]);
    b.fakes.register.setCompleteness({ prices: true, discounts: false });
    expect(render(withdrawn, billNow(b))).toBe(WITHDRAWN_DISCOUNTS_INCOMPLETE);
    expect(withdrawn.states?.()).toEqual([]);
    b.fakes.register.setCompleteness({ prices: true, discounts: true });
    expect(render(withdrawn, billNow(b))).toBe(WITHDRAWN_ALONE);
  });

  it('[T11][F06] an outcome with the total given before the line that the earlier review total no longer stands is not one that follows it, sent or not: the line has the total', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    b.fakes.register.setQuantity(COFFEE, 1);
    const status = statusLine(
      b,
      record(coffee, 'setQuantity', 'VERIFIED', { observed: observedNow(b, coffee) }),
    );
    const withdrawn = withdrawnBy(b, () => b.fakes.register.scan(COFFEE));
    expect(render(withdrawn, billNow(b)), 'not sent yet').toBe(WITHDRAWN_1140);
    render(status, billNow(b));
    expect(render(withdrawn, billNow(b)), 'sent').toBe(WITHDRAWN_1140);
  });

  it('[T11][F06] an outcome with the total whose place a later status of the same write has taken is never said: the line that the earlier review total no longer stands has the total unless the later one gives it', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const withdrawn = withdrawnBy(b, () => b.fakes.register.setQuantity(COFFEE, 1));
    const observed = observedNow(b, coffee);
    const applied = record(coffee, 'setQuantity', 'VERIFIED', { observed });
    statusLine(b, applied);
    expect(render(withdrawn, billNow(b)), 'the outcome to come').toBe(WITHDRAWN_ALONE);
    statusLine(b, record(coffee, 'setQuantity', 'STALE', { id: 'outcome-request-2', observed }));
    expect(render(withdrawn, billNow(b)), 'its place taken').toBe(WITHDRAWN_900);
    statusLine(b, applied);
    expect(render(withdrawn, billNow(b)), 'taken again by one with the total').toBe(
      WITHDRAWN_ALONE,
    );
  });

  it.each([
    { ending: 'the lane has ended', by: { kind: 'laneEnded', reason: 'laneCancelled' } },
    { ending: 'the checkout has completed', by: { kind: 'checkoutCompleted' } },
  ] as const)(
    '[T11][T14][F06] a request applied on a ready basket, and $ending before the first line is sent: its outcome is worded as for a call with no bill, so the first line gives the total or why there is none',
    ({ by }) => {
      const b = bench();
      const coffee = lineNow(b, COFFEE);
      const withdrawn = withdrawnBy(b, () => b.fakes.register.setQuantity(COFFEE, 1));
      const status = statusLine(
        b,
        record(coffee, 'setQuantity', 'VERIFIED', { observed: observedNow(b, coffee) }),
      );
      b.controls.open = () => null;
      b.dialog.heard(by);
      expect(render(withdrawn, billNow(b))).toBe(WITHDRAWN_900);
      expect(render(withdrawn, NO_BILL)).toBe(WITHDRAWN_NO_BILL);
      expect(render(status, billNow(b))).toBe(CONFIRMED_NO_BILL);
    },
  );

  const CONFIRMED = 'The register confirmed your request.';
  const ONE_PACKET = 'Your bill now shows one packet.';
  const RICE_OFFER = 'Your bill now shows a discount of forty rupees on rice.';
  const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
  const PRICES_WHY = 'The total is unavailable, because the price information is incomplete.';
  const DISCOUNTS_WHY = 'The total is unavailable, because the discount information is incomplete.';
  const STALE_WHY =
    'The total is unavailable right now, because the register has stopped sending updates.';
  const RICE_STALE =
    'Your request for rice was closed, because the item changed on the bill. You can make a new request.';

  /** A request applied on a ready basket, once its first line was said without the total. */
  interface LeftOut {
    readonly withdrawn: OutcomeLine;
    /** The outcome still to come, which was to give the total. */
    readonly status: OutcomeLine;
    /** The line of the request as it was before the change, and as the change left it. */
    readonly before: LineFacts;
    readonly observed: RequestObservedLine;
  }

  function totalLeftOut(b: Bench, sku: Sku, kind: RequestKind, edit: (b: Bench) => void): LeftOut {
    const before = lineNow(b, sku);
    const withdrawn = withdrawnBy(b, edit);
    const observed = observedNow(b, before);
    const status = statusLine(b, record(before, kind, 'VERIFIED', { observed }));
    expect(render(withdrawn, billNow(b)), 'the first line').toBe(WITHDRAWN_ALONE);
    expect(withdrawn.states?.(), 'what the first line states').toEqual([]);
    return { withdrawn, status, before, observed };
  }

  const riceOfferApplied = (b: Bench): LeftOut =>
    totalLeftOut(b, RICE, 'discountReview', () => b.fakes.register.setDiscount(RICE, 4_000));
  const coffeeSetToOne = (b: Bench): LeftOut =>
    totalLeftOut(b, COFFEE, 'setQuantity', () => b.fakes.register.setQuantity(COFFEE, 1));
  const breadRemoved = (b: Bench): LeftOut =>
    totalLeftOut(b, BREAD, 'remove', () => b.fakes.register.setQuantity(BREAD, 0));

  /** Fails unless the line says exactly these words from this view, and states exactly this. */
  function says(
    line: OutcomeLine,
    view: BasketView,
    words: string,
    states: readonly object[],
  ): void {
    for (const keyed of [true, false]) {
      expect(render(line, view, keyed), `keyed ${String(keyed)}`).toBe(words);
      expect(line.states?.(), 'what the words state').toEqual(states);
    }
  }

  it.each([
    {
      named: 'the discount is taken off again',
      then: (b: Bench) => {
        b.fakes.register.setDiscount(RICE, 0);
      },
      total: TOTAL_1140,
    },
    {
      named: 'the item is removed',
      then: (b: Bench) => {
        b.fakes.register.setQuantity(RICE, 0);
      },
      total: 'Your current total is seven hundred forty rupees.',
    },
    {
      named: 'the item is removed and scanned again, without the discount',
      then: (b: Bench) => {
        b.fakes.register.setQuantity(RICE, 0);
        b.fakes.register.scan(RICE);
      },
      total: TOTAL_1140,
    },
  ])(
    '[T11][F06] the rice offer applied on a ready basket, the first line said without the total, then $named before the outcome is sent: the outcome, whose own words give no total, ends with the total now, and states it',
    ({ then, total }) => {
      const b = bench();
      const { status } = riceOfferApplied(b);
      then(b);
      says(status, billNow(b), `${CONFIRMED} ${total}`, [TOTAL]);
    },
  );

  it.each([
    {
      named: 'coffee set to one',
      applied: coffeeSetToOne,
      complete: { prices: false, discounts: true },
      words: `${ONE_PACKET} ${PRICES_WHY}`,
      stated: ['quantity'],
    },
    {
      named: 'coffee set to one',
      applied: coffeeSetToOne,
      complete: { prices: true, discounts: false },
      words: `${ONE_PACKET} ${DISCOUNTS_WHY}`,
      stated: ['quantity'],
    },
    {
      named: 'bread removed',
      applied: breadRemoved,
      complete: { prices: false, discounts: true },
      words: `Bread is no longer on your bill. ${PRICES_WHY}`,
      stated: ['quantity'],
    },
    {
      named: 'the rice offer applied',
      applied: riceOfferApplied,
      complete: { prices: false, discounts: true },
      words: `${RICE_OFFER} ${PRICES_WHY}`,
      stated: ['discount'],
    },
    {
      named: 'the rice offer applied',
      applied: riceOfferApplied,
      complete: { prices: true, discounts: false },
      words: `${CONFIRMED} ${DISCOUNTS_WHY}`,
      stated: [],
    },
  ])(
    '[T11][F06] $named on a ready basket, the first line said without the total, then complete prices $complete.prices and complete discounts $complete.discounts before the outcome is sent: the outcome ends with why there is no total, said once, and does not state the total',
    ({ applied, complete, words, stated }) => {
      const b = bench();
      const { status, before } = applied(b);
      b.fakes.register.setCompleteness(complete);
      const { lineId } = before;
      says(
        status,
        billNow(b),
        words,
        stated.map((field) => ({ field, lineId })),
      );
    },
  );

  it.each([
    { named: 'stale', view: STALE_VIEW },
    { named: 'missing updates', view: GAP_VIEW },
  ])(
    '[T11][T13][F06] a request applied on a ready basket, the first line said without the total, and the bill is $named as the outcome is sent: the outcome already says that the bill cannot be read, so nothing is added, and it states nothing',
    ({ view }) => {
      for (const applied of [coffeeSetToOne, breadRemoved, riceOfferApplied]) {
        says(applied(bench()).status, view, CONFIRMED_NO_BILL, []);
      }
    },
  );

  it.each([
    { ending: 'the lane has ended', by: { kind: 'laneEnded', reason: 'laneReset' } },
    { ending: 'the checkout has completed', by: { kind: 'checkoutCompleted' } },
  ] as const)(
    '[T11][T14][F06] the rice offer applied on a ready basket, the first line said without the total, the discount taken off again, and $ending before the outcome is sent: nothing is added to the outcome, which gives no amount, also from a bill that can still be read',
    ({ by }) => {
      const b = bench();
      const { status } = riceOfferApplied(b);
      b.fakes.register.setDiscount(RICE, 0);
      b.controls.open = () => null;
      b.dialog.heard(by);
      for (const view of [billNow(b), STALE_VIEW, NO_BILL]) {
        says(status, view, CONFIRMED_NO_BILL, []);
      }
      b.fakes.register.setCompleteness({ prices: false, discounts: true });
      says(status, billNow(b), CONFIRMED_NO_BILL, []);
    },
  );

  it('[T11][T12][F06] the first line said without the total, the discount taken off again, and the outcome said more than once: each time by the same rule from the bill as it is then: the total then; once its own words give the total, that total alone; why there is none; nothing added while the bill cannot be read', () => {
    const b = bench();
    const { status, before } = riceOfferApplied(b);
    const { register } = b.fakes;
    register.setDiscount(RICE, 0);
    says(status, billNow(b), `${CONFIRMED} ${TOTAL_1140}`, [TOTAL]);
    register.scan(BREAD);
    says(
      status,
      billNow(b),
      `${CONFIRMED} Your current total is one thousand two hundred forty rupees.`,
      [TOTAL],
    );
    register.setDiscount(RICE, 4_000);
    says(
      status,
      billNow(b),
      `${RICE_OFFER} Your current total is one thousand two hundred rupees.`,
      [{ field: 'discount', lineId: before.lineId }, TOTAL],
    );
    register.setDiscount(RICE, 0);
    register.setCompleteness({ prices: false, discounts: true });
    says(status, billNow(b), `${CONFIRMED} ${PRICES_WHY}`, []);
    says(status, STALE_VIEW, CONFIRMED_NO_BILL, []);
  });

  it('[T11][T12][F06] the first line said without the total, the outcome said with it, then the discount taken off before the outcome is said again: it ends with the total now', () => {
    const b = bench();
    const { status } = riceOfferApplied(b);
    expect(render(status, billNow(b))).toBe(
      `${RICE_OFFER} Your current total is one thousand one hundred rupees.`,
    );
    b.fakes.register.setDiscount(RICE, 0);
    says(status, billNow(b), `${CONFIRMED} ${TOTAL_1140}`, [TOTAL]);
  });

  it('[T11][F06] an edit after Ready by the cashier alone, its line said with the total, then the rice offer applied and taken off again before its outcome is sent: nothing is added to the outcome', () => {
    const b = bench();
    const withdrawn = withdrawnBy(b, () => b.fakes.register.scan(BREAD));
    says(
      withdrawn,
      billNow(b),
      `${WITHDRAWN_ALONE} Your current total is one thousand two hundred forty rupees.`,
      [TOTAL],
    );
    const rice = lineNow(b, RICE);
    b.fakes.register.setDiscount(RICE, 4_000);
    const observed = observedNow(b, rice);
    const status = statusLine(b, record(rice, 'discountReview', 'VERIFIED', { observed }));
    b.fakes.register.setDiscount(RICE, 0);
    says(status, billNow(b), CONFIRMED, []);
  });

  it('[T11][F06] a change made by hand on a ready basket, the first line said with the total: nothing is added to the outcome, also once the prices are incomplete', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const { lineId } = coffee;
    const withdrawn = withdrawnBy(b, () => b.fakes.register.setQuantity(COFFEE, 1));
    const observed = observedNow(b, coffee);
    const status = statusLine(
      b,
      record(coffee, 'setQuantity', 'VERIFIED', { origin: 'MANUAL', observed }),
    );
    says(withdrawn, billNow(b), WITHDRAWN_900, [TOTAL]);
    const quantity = [{ field: 'quantity', lineId }];
    says(status, billNow(b), 'Your bill already shows one.', quantity);
    b.fakes.register.setCompleteness({ prices: false, discounts: true });
    says(status, billNow(b), 'Your bill already shows one.', quantity);
  });

  it('[T11][F06] an outcome already sent as the first line is said, so that line has the total: said again once the discount was taken off, nothing is added to the outcome', () => {
    const b = bench();
    const rice = lineNow(b, RICE);
    const withdrawn = withdrawnBy(b, () => b.fakes.register.setDiscount(RICE, 4_000));
    const observed = observedNow(b, rice);
    const status = statusLine(b, record(rice, 'discountReview', 'VERIFIED', { observed }));
    const total = 'Your current total is one thousand one hundred rupees.';
    expect(render(status, billNow(b))).toBe(`${RICE_OFFER} ${total}`);
    says(withdrawn, billNow(b), `${WITHDRAWN_ALONE} ${total}`, [TOTAL]);
    b.fakes.register.setDiscount(RICE, 0);
    says(status, billNow(b), CONFIRMED, []);
  });

  it('[T11][F06] the total left out of the first line and said by its outcome, then a second request applied and undone later on the same call: nothing is added to the second outcome', () => {
    const b = bench();
    const { status } = riceOfferApplied(b);
    b.fakes.register.setDiscount(RICE, 0);
    says(status, billNow(b), `${CONFIRMED} ${TOTAL_1140}`, [TOTAL]);

    const rice = lineNow(b, RICE);
    b.fakes.register.setDiscount(RICE, 4_000);
    const observed = observedNow(b, rice);
    const second = statusLine(
      b,
      record(rice, 'discountReview', 'VERIFIED', { id: 'outcome-request-2', observed }),
    );
    b.fakes.register.setDiscount(RICE, 0);
    says(second, billNow(b), CONFIRMED, []);
  });

  it('[T11][F06] the first line said without the total, then the outcome still to come replaced by a later status of the same write, whose own words give no total: the later one ends with the total now, or with why there is none', () => {
    const b = bench();
    const { before, observed } = riceOfferApplied(b);
    const later = statusLine(
      b,
      record(before, 'discountReview', 'STALE', { id: 'outcome-request-2', observed }),
    );
    expect(later.coalesceKey, 'the same write').toBe(
      lineChangeKey(before.lineId, observed.lineVersion),
    );
    says(
      later,
      billNow(b),
      `${RICE_STALE} Your current total is one thousand one hundred rupees.`,
      [TOTAL],
    );
    b.fakes.register.setCompleteness({ prices: true, discounts: false });
    says(later, billNow(b), `${RICE_STALE} ${DISCOUNTS_WHY}`, []);
    // These words do not say that the bill cannot be read, so the line says why there is no total.
    says(
      later,
      STALE_VIEW,
      `Your request was closed, because the item changed on the bill. You can make a new request. ${STALE_WHY}`,
      [],
    );
  });

  it('[T11][F06] the first line said without the total, then the outcome still to come replaced by a later outcome of the same write: the later one gives the total once, and ends with the total also when the discount was taken off again', () => {
    const b = bench();
    const { before, observed } = riceOfferApplied(b);
    const later = statusLine(
      b,
      record(before, 'discountReview', 'VERIFIED', { id: 'outcome-request-2', observed }),
    );
    expect(render(later, billNow(b))).toBe(
      `${RICE_OFFER} Your current total is one thousand one hundred rupees.`,
    );
    b.fakes.register.setDiscount(RICE, 0);
    says(later, billNow(b), `${CONFIRMED} ${TOTAL_1140}`, [TOTAL]);
  });

  it('[T11][F06] the outcome still to come replaced by a later status of the same write before the first line is said, so that line has the total: nothing is added to the later status', () => {
    const b = bench();
    const rice = lineNow(b, RICE);
    const withdrawn = withdrawnBy(b, () => b.fakes.register.setDiscount(RICE, 4_000));
    const observed = observedNow(b, rice);
    statusLine(b, record(rice, 'discountReview', 'VERIFIED', { observed }));
    const later = statusLine(
      b,
      record(rice, 'discountReview', 'STALE', { id: 'outcome-request-2', observed }),
    );
    says(
      withdrawn,
      billNow(b),
      `${WITHDRAWN_ALONE} Your current total is one thousand one hundred rupees.`,
      [TOTAL],
    );
    says(later, billNow(b), RICE_STALE, []);
  });

  it('[T11][F06] End from READY: one answer line with no key and no place, the closing words, then the call ends', () => {
    const b = bench();
    b.fakes.register.setState('READY');
    b.fakes.register.setState('CLOSED');
    const words = b.dialog.heard({ kind: 'checkoutCompleted' });
    expect(words.then, 'what the call does then').toBe('end');
    const line = only(words);
    expect(shapeOf(line)).toEqual({ priority: 'answer' });
    sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], CLOSING);
  });

  it('[T11][F06] once the checkout has completed, a status still heard is worded as for a call with no bill: no item and no offer, also from a view that is still available', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    b.fakes.register.setState('READY');
    b.fakes.register.setState('CLOSED');
    b.dialog.heard({ kind: 'checkoutCompleted' });
    const expired = record(coffee, 'setQuantity', 'EXPIRED', { expiredReason: 'timeout' });
    const line = only(b.dialog.heard({ kind: 'requestStatus', request: expired }));
    sameEverywhere(line, [billNow(b)], 'Your request expired before the cashier acted on it.');
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The end of the lane
 * ------------------------------------------------------------------------------------------ */

describe('[T14][F08] the end of the lane', () => {
  it.each(LANE_ENDS)(
    '[T14][F08] $reason with no request open: one answer line with no key and no place, to pair again, then the call ends',
    ({ reason, words }) => {
      const b = bench();
      b.controls.open = () => null;
      const said = b.dialog.heard({ kind: 'laneEnded', reason });
      expect(said.then, 'what the call does then').toBe('end');
      const line = only(said);
      expect(shapeOf(line)).toEqual({ priority: 'answer' });
      sameEverywhere(line, [billNow(b), ...NOT_AVAILABLE], words);
    },
  );

  it.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[T14][F08] the lane ends with a request %s: first an outcome line that the request was approved and the register has not confirmed the change, naming its item from the view as the lane ends, then the words to pair again, then the call ends',
    (status) => {
      for (const { reason, words } of LANE_ENDS) {
        const b = bench();
        const open = record(lineNow(b, COFFEE), 'setQuantity', status);
        b.controls.open = () => open;
        b.controls.latest = () => open;
        const said = b.dialog.heard({ kind: 'laneEnded', reason });
        expect(said.then, `${reason}: what the call does then`).toBe('end');
        expect(said.lines.map(shapeOf), `${reason}: the lines given`).toEqual([
          { priority: 'outcome' },
          { priority: 'answer' },
        ]);
        const [unresolved, ending] = said.lines;
        if (unresolved === undefined || ending === undefined) throw new Error('Two lines.');
        // The item was read as the lane ended: the view as the line is sent has no basket.
        sameEverywhere(unresolved, [billNow(b), ...NOT_AVAILABLE], UNRESOLVED_COFFEE);
        sameEverywhere(ending, [billNow(b), ...NOT_AVAILABLE], words);
      }
    },
  );

  it.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[T14][F08] the lane ends with a request %s while the view is not available, or cannot be read: the same lines, without the item',
    (status) => {
      for (const view of [() => STALE_VIEW, throwing]) {
        const b = bench();
        const open = record(lineNow(b, COFFEE), 'setQuantity', status);
        b.controls.open = () => open;
        b.controls.latest = () => open;
        b.controls.view = view;
        const said = b.dialog.heard({ kind: 'laneEnded', reason: 'laneCancelled' });
        expect(said.then).toBe('end');
        expect(said.lines.map(shapeOf)).toEqual([{ priority: 'outcome' }, { priority: 'answer' }]);
        const [unresolved, ending] = said.lines;
        if (unresolved === undefined || ending === undefined) throw new Error('Two lines.');
        sameEverywhere(unresolved, [STALE_VIEW, NO_BILL], UNRESOLVED);
        sameEverywhere(ending, [NO_BILL], CANCELLED_ENDS);
      }
    },
  );

  it.each(['QUEUED', 'DELIVERED', 'DISCUSS'] as const)(
    '[T14][F08] the lane ends with a request %s: only the words to pair again, then the call ends; that request’s status, EXPIRED, then says why with no item and no offer, also from a view that is still available',
    (status) => {
      for (const { reason, words, expired } of [
        {
          reason: 'laneReset',
          words: RESET_ENDS,
          expired: 'Your request was cancelled, because the checkout was reset.',
        },
        {
          reason: 'laneCancelled',
          words: CANCELLED_ENDS,
          expired: 'Your request was cancelled, because the checkout was cancelled.',
        },
      ] as const) {
        const b = bench();
        const coffee = lineNow(b, COFFEE);
        const open = record(coffee, 'setQuantity', status);
        b.controls.open = () => open;
        b.controls.latest = () => open;
        const said = b.dialog.heard({ kind: 'laneEnded', reason });
        expect(said.then, `${reason}: what the call does then`).toBe('end');
        const line = only(said);
        expect(shapeOf(line)).toEqual({ priority: 'answer' });
        sameEverywhere(line, [billNow(b)], words);

        const closed = record(coffee, 'setQuantity', 'EXPIRED', {
          expiredReason: reason,
          version: 2,
        });
        b.controls.open = () => null;
        b.controls.latest = () => closed;
        const after = b.dialog.heard({ kind: 'requestStatus', request: closed });
        expect(after.then).toBe('stay');
        const status_ = only(after);
        expect(shapeOf(status_)).toEqual({ priority: 'outcome', place: 'status' });
        sameEverywhere(status_, [billNow(b), ...NOT_AVAILABLE], expired);
      }
    },
  );

  it('[T14][F08] once the lane has ended, no line about an open state heard before it is said, while a line about a settled request is said with no item and no quantity', () => {
    const b = bench();
    const coffee = lineNow(b, COFFEE);
    const rice = lineNow(b, RICE);
    const standing: {
      readonly name: string;
      readonly line: OutcomeLine;
      readonly latest: Request;
    }[] = [];
    const heardFor = (name: string, latest: Request, announcement: OutcomeAnnouncement): void => {
      b.controls.latest = () => latest;
      standing.push({ name, line: only(b.dialog.heard(announcement)), latest });
    };
    ['QUEUED', 'DELIVERED', 'DISCUSS', 'UNCERTAIN'].forEach((status, at) => {
      const request = record(coffee, 'setQuantity', status as RequestStatus, {
        id: `outcome-request-${String(at + 1)}`,
      });
      heardFor(status, request, { kind: 'requestStatus', request });
    });
    const queued = record(coffee, 'setQuantity', 'QUEUED', { id: 'outcome-request-5' });
    heardFor('the receipt notice', queued, {
      kind: 'receiptOutstanding',
      requestId: queued.requestId,
    });
    const pending = record(coffee, 'setQuantity', 'APPROVED_PENDING', { id: 'outcome-request-6' });
    heardFor('the approval notice', pending, {
      kind: 'approvedWaiting',
      requestId: pending.requestId,
    });
    const blocking = record(rice, 'discountReview', 'DELIVERED', { id: 'outcome-request-7' });
    for (const action of ['ready', 'end'] as const) {
      heardFor(`${action} refused`, blocking, {
        kind: 'closeBlocked',
        requestId: blocking.requestId,
        action,
      });
    }
    const declined = record(coffee, 'setQuantity', 'DECLINED', { id: 'outcome-request-8' });
    b.controls.latest = () => declined;
    const settled = only(b.dialog.heard({ kind: 'requestStatus', request: declined }));

    for (const { name, line, latest } of standing) {
      b.controls.latest = () => latest;
      expect(render(line, billNow(b)), `${name}, before the lane ends`).not.toBe('');
    }
    b.controls.open = () => null;
    b.dialog.heard({ kind: 'laneEnded', reason: 'laneReset' });
    for (const { name, line, latest } of standing) {
      b.controls.latest = () => latest;
      expect(render(line, billNow(b), true), `${name}, once the lane has ended`).toBe('');
      expect(render(line, billNow(b), false), `${name}, once the lane has ended`).toBe('');
    }
    b.controls.latest = () => declined;
    sameEverywhere(settled, [billNow(b)], 'The cashier declined your request.');
  });

  it.each(LANE_ENDS)(
    '[T14][F08] $reason when the open request cannot be read: the fault is thrown on to the conversation, and the dialog gives no words for it',
    ({ reason }) => {
      const b = bench();
      b.controls.open = () => {
        throw new Error('The open request cannot be read.');
      };
      expect(() => b.dialog.heard({ kind: 'laneEnded', reason })).toThrow(
        'The open request cannot be read.',
      );
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * What no line says
 * ------------------------------------------------------------------------------------------ */

/** One announcement on a new call, with the number of lines it gives. */
interface Case {
  readonly name: string;
  readonly lines: number;
  readonly words: (b: Bench) => OutcomeWords;
}

/** Every request kind, on the item the sample basket holds for it. */
const KINDS: readonly (readonly [Sku, RequestKind])[] = [
  [COFFEE, 'setQuantity'],
  [BREAD, 'remove'],
  [TEA, 'priceReview'],
  [RICE, 'discountReview'],
];

/** A request status heard for a request that is the call's latest, and its open one if open. */
function statusCase(
  name: string,
  sku: Sku,
  kind: RequestKind,
  status: RequestStatus,
  settled: Settled = {},
): Case {
  return {
    name,
    lines: status === 'APPROVED_PENDING' ? 0 : 1,
    words: (b) => {
      const request = record(lineNow(b, sku), kind, status, settled);
      b.controls.latest = () => request;
      b.controls.open = () => (isTerminalRequestStatus(status) ? null : request);
      return b.dialog.heard({ kind: 'requestStatus', request });
    },
  };
}

/** Every status, request kind, origin and reason, and every other announcement. */
function everyCase(): Case[] {
  const cases: Case[] = [];
  for (const [sku, kind] of KINDS) {
    const approvable = kind !== 'priceReview';
    for (const status of [
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'DECLINED',
      'WITHDRAWN',
      'STALE',
    ] as const) {
      cases.push(statusCase(`${kind} ${status}`, sku, kind, status));
    }
    if (approvable) {
      for (const status of ['APPROVED_PENDING', 'UNCERTAIN'] as const) {
        cases.push(statusCase(`${kind} ${status}`, sku, kind, status));
      }
      for (const failedReason of FAILED_REASONS) {
        cases.push(
          statusCase(`${kind} FAILED ${failedReason}`, sku, kind, 'FAILED', { failedReason }),
        );
      }
    }
    for (const origin of approvable ? (['COMMAND', 'MANUAL'] as const) : (['MANUAL'] as const)) {
      cases.push(statusCase(`${kind} VERIFIED ${origin}`, sku, kind, 'VERIFIED', { origin }));
    }
    if (kind === 'priceReview' || kind === 'discountReview') {
      cases.push(statusCase(`${kind} REVIEWED_NO_CHANGE`, sku, kind, 'REVIEWED_NO_CHANGE'));
    }
    for (const expiredReason of EXPIRED_REASONS) {
      cases.push(
        statusCase(`${kind} EXPIRED ${expiredReason}`, sku, kind, 'EXPIRED', { expiredReason }),
      );
    }
  }

  const standingAs = (b: Bench, status: RequestStatus, sku: Sku = COFFEE): Request => {
    const request = record(
      lineNow(b, sku),
      sku === COFFEE ? 'setQuantity' : 'discountReview',
      status,
    );
    b.controls.latest = () => request;
    b.controls.open = () => request;
    return request;
  };
  cases.push({
    name: 'the receipt notice',
    lines: 1,
    words: (b) =>
      b.dialog.heard({ kind: 'receiptOutstanding', requestId: standingAs(b, 'QUEUED').requestId }),
  });
  cases.push({
    name: 'the approval notice',
    lines: 1,
    words: (b) =>
      b.dialog.heard({
        kind: 'approvedWaiting',
        requestId: standingAs(b, 'APPROVED_PENDING').requestId,
      }),
  });
  for (const action of ['ready', 'end'] as const) {
    cases.push({
      name: `${action} refused`,
      lines: 1,
      words: (b) =>
        b.dialog.heard({
          kind: 'closeBlocked',
          requestId: standingAs(b, 'DELIVERED', RICE).requestId,
          action,
        }),
    });
  }
  for (const kind of ['basketReady', 'reviewWithdrawn', 'checkoutCompleted'] as const) {
    cases.push({ name: kind, lines: 1, words: (b) => b.dialog.heard({ kind }) });
  }
  for (const { reason } of LANE_ENDS) {
    cases.push({
      name: `${reason} with no request open`,
      lines: 1,
      words: (b) => {
        b.controls.open = () => null;
        return b.dialog.heard({ kind: 'laneEnded', reason });
      },
    });
    for (const status of ['QUEUED', 'APPROVED_PENDING', 'UNCERTAIN'] as const) {
      cases.push({
        name: `${reason} with a request ${status}`,
        lines: status === 'QUEUED' ? 1 : 2,
        words: (b) => {
          standingAs(b, status);
          return b.dialog.heard({ kind: 'laneEnded', reason });
        },
      });
    }
  }
  return cases;
}

/** Views of the sample basket: scanning, ready and closed on a staffed call, a solo demo's, and none. */
function everyView(): BasketView[] {
  const staffed = bench();
  const scanning = billNow(staffed);
  staffed.fakes.register.setState('READY');
  const ready = billNow(staffed);
  staffed.fakes.register.setState('CLOSED');
  const closed = billNow(staffed);
  const solo = billNow(bench('solo'));
  return [scanning, ready, closed, solo, ...NOT_AVAILABLE];
}

/**
 * Every line of every case, rendered from every view, with its key sentence and without it: each
 * case on a new call, so that nothing heard for one changes another. Fails unless each case gives
 * its lines and each line has words.
 */
function everyText(): { readonly label: string; readonly text: string }[] {
  const views = everyView();
  const texts: { readonly label: string; readonly text: string }[] = [];
  for (const { name, lines, words } of everyCase()) {
    const said = words(bench());
    expect(said.lines, `${name}: the lines given`).toHaveLength(lines);
    said.lines.forEach((line, at) => {
      for (const view of views) {
        for (const keyed of [true, false]) {
          const label = `${name}, line ${String(at + 1)}, keyed ${String(keyed)}, from ${describeView(view)}`;
          const text = render(line, view, keyed);
          expect(text, label).not.toBe('');
          texts.push({ label, text });
        }
      }
    });
  }
  return texts;
}

describe('[T11][F06] what no line says', () => {
  it('[T11] no line of any announcement, for any status, request kind, origin or reason, from any view, with or without its key sentence, says paid, pay or payment', () => {
    const texts = everyText();
    for (const { label, text } of texts) {
      expect(text, label).not.toMatch(/paid|payment/i);
      expect(text, label).not.toMatch(/\bpay\b/i);
    }
  });

  it('[F06] no line of any announcement holds a currency sign, or a digit other than the key a sentence names: every amount and count is said in words', () => {
    const texts = everyText();
    for (const { label, text } of texts) {
      expect(text, label).not.toMatch(/[₹$€£]|\bRs\b|\bINR\b/);
      expect(text.replace(/\bPress [0-9]\b/g, 'Press'), label).not.toMatch(/\d/);
    }
  });

  it('[F06] a request status whose request cannot be read: the fault is thrown on as the words are asked for', () => {
    const b = bench();
    const unreadable = {
      kind: 'requestStatus',
      get request(): Request {
        throw new Error('This request cannot be read.');
      },
    } as unknown as OutcomeAnnouncement;
    expect(() => b.dialog.heard(unreadable)).toThrow('This request cannot be read.');
  });
});
