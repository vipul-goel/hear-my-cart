import {
  CommandIdSchema,
  RequestSchema,
  isAddition,
  type AddItemRequest,
  type Request,
} from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import type { DraftFacts, LineFacts } from '../../../../services/facade.js';
import { lineOf } from '../../controller/key-lines-support.js';
import { quietCall, readSince, type AskingCall, type CallThatReads } from './test-support.js';

/*
 * What becomes of an item asked to be added and of a topic for the cashier, and the reading of the
 * bill beside it, in a whole call (docs/TEST_PLAN.md, T05 and T08; docs/FEATURES.md, F03 and F06):
 * the outcome tells the new line once, and the reading tells neither that line nor the same total
 * again. Each request is made directly through the facades of the call, with a consent that was
 * used up, and the cashier and the register act on it in the test. Every line said is collected.
 */

const FILTER_COFFEE = 'COF-F';
const TEA = 'TEA';
const ITEM = { sku: FILTER_COFFEE, variant: STANDARD_VARIANT };

const SENDING = 'Sending your request.';
const ONE = 'one packet of filter coffee, two hundred sixty rupees.';
const TWO = 'two packets of filter coffee, five hundred twenty rupees.';
const ITEM_READ = 'Filter coffee, two hundred grams, two hundred sixty rupees.';
const TOTAL_1400 = 'Your current total is one thousand four hundred rupees.';
const TOTAL_1660 = 'Your current total is one thousand six hundred sixty rupees.';
const FRESH = 'You can make a new request.';

const aboutTheItem = (texts: readonly string[]): string[] =>
  texts.filter((text) => /filter coffee/iu.test(text));

/** A call that was read its bill, whose tracker can say that a line was heard. */
const quiet = (mode: 'staffed' | 'solo' = 'staffed'): Promise<AskingCall> =>
  quietCall({ tracker: 'scripted', mode });

/** Sends the request of this draft, and lets the call say that it is on its way. */
async function sent(
  call: CallThatReads,
  made: { readonly ok: boolean; readonly value?: DraftFacts },
): Promise<Request> {
  const { h } = call;
  if (made.value === undefined) throw new Error('expected a draft');
  const { draft, targetVersion } = made.value;
  const submitted = h.fakes.request.submit({
    id: 'a-consent',
    call: h.fakes.callHandle,
    subject: { kind: 'draft', draftId: draft.draftId },
    targetVersion,
    state: 'consumed',
  });
  if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
  expect(await call.heardOut()).toEqual([SENDING]);
  call.fresh();
  return submitted.value;
}

async function addition(call: CallThatReads, quantity: number): Promise<AddItemRequest> {
  const request = await sent(call, call.h.fakes.draft.createAddition(ITEM, quantity));
  if (!isAddition(request)) throw new Error('expected an addition');
  return request;
}

/** The request as it stands, with these changes, told to the call as the register tells them. */
function moved({ h }: CallThatReads, changes: Partial<Request>): void {
  const now = h.fakes.request.latest();
  if (now === null) throw new Error('expected a request');
  const next = h.fakes.requests.update(now.requestId, changes);
  expect(RequestSchema.safeParse(next).error).toBeUndefined();
}

/** This many packets come on the bill, on the item's line. */
function written({ h }: CallThatReads, quantity: number): LineFacts {
  const scanned = h.fakes.register.scan(FILTER_COFFEE);
  return quantity === 1 ? scanned : h.fakes.register.setQuantity(FILTER_COFFEE, quantity);
}

/** What a request notes of the line that the register showed of its item. */
function observed({ h }: CallThatReads, { lineId, version, quantity }: LineFacts) {
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  const activeLine = { lineId, lineVersion: version, quantity, discountPaise: 0 };
  return { observed: { revision: view.revision, activeLine } };
}

function approve(call: CallThatReads, { timestamps }: Request): void {
  const now = call.h.scheduler.now();
  moved(call, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...timestamps, approvedAt: now, updatedAt: now },
  });
}

/** The cashier approves the addition, and the register adds the item in the same step. */
function approveAndAdd(call: CallThatReads, request: AddItemRequest): void {
  approve(call, request);
  const line = written(call, request.quantity);
  moved(call, { status: 'VERIFIED', origin: 'COMMAND', ...observed(call, line) });
}

/** The cashier scans the item by hand, which settles the open request in the same step. */
function scanByHand(call: CallThatReads, status: 'VERIFIED' | 'STALE'): void {
  const line = written(call, 1);
  const origin = status === 'VERIFIED' ? 'MANUAL' : null;
  moved(call, { status, origin, ...observed(call, line) });
}

describe('[T05][T08] an item asked to be added, in a whole call', () => {
  it.each([
    [1, ONE, TOTAL_1400],
    [2, TWO, TOTAL_1660],
  ] as const)(
    '[T05][T08] %i approved: one line tells the item, its price and the total, and the reading tells none of it again',
    async (quantity, units, total) => {
      for (const mode of ['staffed', 'solo'] as const) {
        const { call } = await quiet(mode);
        const request = await addition(call, quantity);
        const from = call.lines.length;
        approveAndAdd(call, request);
        const texts = await call.heardOut();
        expect(texts.slice(0, 1), mode).toEqual([`Your bill now shows ${units} ${total}`]);
        expect(aboutTheItem(texts)).toHaveLength(1);
        expect(texts.filter((text) => text.includes('current total'))).toHaveLength(1);
        expect(readSince(call, from), 'lines of the reading').toEqual([]);
        if (mode === 'staffed') expect(texts).toHaveLength(1);
      }
    },
  );

  it('[T05][T08] approved, and the register is slow: nothing of the item before the bill shows it, then the outcome alone', async () => {
    const { call } = await quiet();
    const request = await addition(call, 1);
    approve(call, request);
    expect(aboutTheItem(await call.heardOut())).toEqual([]);
    const from = call.lines.length;
    const line = written(call, 1);
    moved(call, { status: 'VERIFIED', origin: 'COMMAND', ...observed(call, line) });
    expect(await call.heardOut()).toEqual([`Your bill now shows ${ONE} ${TOTAL_1400}`]);
    expect(readSince(call, from)).toEqual([]);
  });

  it('[T05] with another item scanned in the same step: the outcome first, whose total holds for both, then that item alone', async () => {
    const { call } = await quiet();
    const request = await addition(call, 1);
    call.h.fakes.register.scan(TEA);
    approveAndAdd(call, request);
    expect(await call.heardOut()).toEqual([
      `Your bill now shows ${ONE} Your current total is one thousand five hundred sixty rupees.`,
      'Tea again. Two boxes now, three hundred twenty rupees.',
    ]);
  });

  it('[T05][T09] scanned by the cashier’s own hand: one line with "already", the item, its price and the total, and the reading tells none of it again', async () => {
    const { call } = await quiet();
    await addition(call, 1);
    const from = call.lines.length;
    scanByHand(call, 'VERIFIED');
    expect(await call.heardOut()).toEqual([`Your bill already shows ${ONE} ${TOTAL_1400}`]);
    expect(readSince(call, from)).toEqual([]);
  });

  it('[T05][T09] two asked for and one scanned by hand: what the bill shows now, that they can ask again, and no second telling of the item', async () => {
    const { call } = await quiet();
    await addition(call, 2);
    const from = call.lines.length;
    scanByHand(call, 'STALE');
    const [outcome, ...rest] = await call.heardOut();
    expect(outcome).toBe(
      `Your request for two packets of filter coffee was closed. Your bill shows ${ONE} ${FRESH}`,
    );
    expect(rest).toEqual([expect.stringMatching(/^Your current total is one thousand four hun/u)]);
    expect(aboutTheItem(readSince(call, from))).toEqual([]);
  });

  it('[T05] a scan that the reading told before the outcome came is not taken back: the outcome is said once all the same', async () => {
    const { call } = await quiet();
    await addition(call, 1);
    const line = written(call, 1);
    const read = await call.heardOut();
    expect(read[0]).toBe(ITEM_READ);
    expect(aboutTheItem(read)).toEqual([ITEM_READ]);
    moved(call, { status: 'VERIFIED', origin: 'MANUAL', ...observed(call, line) });
    expect(await call.heardOut()).toEqual([`Your bill already shows ${ONE} ${TOTAL_1400}`]);
  });

  it('[T05] what changes on that line afterwards is read as of an item that the shopper knows', async () => {
    const { call } = await quiet();
    approveAndAdd(call, await addition(call, 1));
    await call.heardOut();
    call.h.fakes.register.scan(FILTER_COFFEE);
    expect(await call.heardOut()).toEqual([
      'Filter coffee again. Two packets now, five hundred twenty rupees.',
      expect.stringMatching(/^Your current total is one thousand six hundred sixty rupees\./u),
    ]);
  });

  it('[T05][T03] with the prices incomplete: the item without an amount, and the reading tells it no second time', async () => {
    const { call } = await quiet();
    const request = await addition(call, 1);
    call.h.fakes.register.setCompleteness({ prices: false, discounts: true });
    const from = call.lines.length;
    approveAndAdd(call, request);
    const texts = await call.heardOut();
    expect(texts[0]).toBe('Your bill now shows one packet of filter coffee, price unavailable.');
    expect(aboutTheItem(readSince(call, from))).toEqual([]);
    expect(texts.join(' ')).not.toMatch(/rupee/u);
  });

  it.each(['totals', 'nothing'] as const)(
    '[T05] with %s read and the alerts on: the outcome, once; no alert tells the same write, and every item asked for later leaves it out',
    async (level) => {
      const c = await quiet();
      const { call, resolver } = c;
      resolver.next = { kind: 'alerts', repeats: true, discounts: true };
      await call.h.utter('Tell me about repeats and discounts.');
      call.reading.setLevel(level, call.h.view());
      await call.heardOut();
      const request = await addition(call, 2);
      const from = call.lines.length;
      approveAndAdd(call, request);
      expect(await call.heardOut()).toEqual([`Your bill now shows ${TWO} ${TOTAL_1660}`]);
      expect(call.lines.slice(from).map(({ priority }) => priority)).toEqual(['outcome']);
      call.reading.setLevel('items', call.h.view());
      expect(aboutTheItem(await call.heardOut())).toEqual([]);
    },
  );
});

describe('[T05][F06] a topic for the cashier, in a whole call', () => {
  it.each([
    ['staffed', 'The cashier marked your request as done.'],
    ['solo', 'The simulated cashier has seen your request. In this demo nobody acts on it.'],
  ] as const)(
    '[T05][F06] closed in a %s call: what the cashier did, once, and nothing of the bill is read for it',
    async (mode, done) => {
      for (const about of ['a line', 'nothing'] as const) {
        const { call } = await quiet(mode);
        const { draft } = call.h.fakes;
        const from = call.lines.length;
        await sent(
          call,
          about === 'a line'
            ? draft.createTopic({ topic: 'itemQuestion', lineId: lineOf(call.h, TEA).lineId })
            : draft.createTopic({ topic: 'bag', lineId: null }),
        );
        moved(call, { status: 'REVIEWED_NO_CHANGE', decision: 'reviewedNoChange' });
        const texts = await call.heardOut();
        expect(texts.filter((text) => text === done)).toHaveLength(1);
        expect(texts.join(' ')).not.toMatch(/rupee|on the register|\btea\b/iu);
        expect(readSince(call, from)).toEqual([]);
      }
    },
  );
});
