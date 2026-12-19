import type { Sku } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { BasketView, SpokenItem } from '../../../services/facade.js';
import {
  CHECKOUT_COMPLETED,
  RECEIPT_OUTSTANDING,
  REVIEW_WITHDRAWN,
  closeBlockedWords,
  laneEndedWords,
  reviewTotalWords,
  reviewWithdrawnWords,
  unconfirmedAtLaneEndWords,
  type LaneEndReason,
} from './index.js';

/*
 * The outcome templates alone, filled from the fake facades' view of the sample basket (instant
 * coffee, two packets; rice, bread and tea, one each). The tests check:
 * - a Ready or End refused while a request is open: the item named by its spoken name, as "this
 *   item" when that name is blank, or not at all when it is not known; "Press 6 for its status."
 *   only when the key sentence is said; and which refusal is said: that the basket cannot be
 *   marked ready yet only for Ready while the basket is scanning, and that the checkout cannot be
 *   finished yet for Ready on a ready or closed basket or from a call with no bill, and for End
 *   in every state;
 * - the review total of a bill with no items, ready and closed; the update after an edit, from the
 *   bill and from a call with no bill;
 * - the words for each reason the lane ends, with no digit; the line for a change approved and not
 *   confirmed as the lane ends, with the item named as a refusal names it;
 * - that the receipt notice and the closing words state no amount and name no key.
 * The dialog's tests (dialog/outcomes/dialog.test.ts) check most of these words again through the
 * dialog, the refusal in each basket state among them; a blank spoken name and a bill with no
 * items are checked here only.
 */

const NO_BILL: BasketView = Object.freeze({ available: false, reason: 'notLinked' });

function facades(): FakeFacades {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000) });
}

function itemOf(f: FakeFacades, sku: Sku): SpokenItem {
  const line = f.register.line(sku);
  if (line === null) throw new Error(`expected ${sku} on the bill`);
  return line.item;
}

/** The view now, which must be available. */
function billNow(f: FakeFacades): BasketView {
  const view = f.query.view();
  if (!view.available) throw new Error('expected the bill');
  return view;
}

const PAIR_AGAIN = 'To carry on, call again and ask the cashier for a new code.';

describe('[F06] a Ready or End refused while a request is open', () => {
  it('[F06] names the item by its spoken name, as "this item" when that name is blank, or not at all when it is not known; "Press 6 for its status." only when the key sentence is said', () => {
    const f = facades();
    const rice = itemOf(f, 'RIC');
    const scanning = billNow(f);
    expect(closeBlockedWords('ready', scanning, rice, true)).toBe(
      'Your basket cannot be marked ready yet, because your request for rice is still open. Press 6 for its status.',
    );
    expect(closeBlockedWords('end', scanning, rice, false)).toBe(
      'The checkout cannot be finished yet, because your request for rice is still open.',
    );
    expect(closeBlockedWords('ready', scanning, { ...rice, spokenName: '  ' }, false)).toBe(
      'Your basket cannot be marked ready yet, because your request for this item is still open.',
    );
    expect(closeBlockedWords('end', scanning, null, true)).toBe(
      'The checkout cannot be finished yet, because your request is still open. Press 6 for its status.',
    );
  });

  it('[F06] that the basket cannot be marked ready yet only for Ready while the basket is scanning; for Ready on a basket that is ready or closed, or from a call with no bill, and for End in every state, that the checkout cannot be finished yet', () => {
    const f = facades();
    const rice = itemOf(f, 'RIC');
    const scanning = billNow(f);
    f.register.setState('READY');
    const ready = billNow(f);
    f.register.setState('CLOSED');
    const closed = billNow(f);
    const readyRefused =
      'Your basket cannot be marked ready yet, because your request for rice is still open. Press 6 for its status.';
    const checkoutRefused =
      'The checkout cannot be finished yet, because your request for rice is still open. Press 6 for its status.';
    expect(closeBlockedWords('ready', scanning, rice, true)).toBe(readyRefused);
    for (const view of [ready, closed, NO_BILL]) {
      expect(closeBlockedWords('ready', view, rice, true)).toBe(checkoutRefused);
    }
    for (const view of [scanning, ready, closed, NO_BILL]) {
      expect(closeBlockedWords('end', view, rice, true)).toBe(checkoutRefused);
    }
  });
});

describe('[F06] the review total and its update', () => {
  it('[F06] a bill with no items: the basket is marked ready, no items are on the bill and the total is zero rupees; once the checkout is closed, the total alone, with no key sentence either way', () => {
    const f = facades();
    for (const sku of ['COF-I', 'RIC', 'BRD', 'TEA'] as const) f.register.setQuantity(sku, 0);
    f.register.setState('READY');
    expect(reviewTotalWords(billNow(f), true)).toBe(
      'Your basket is marked ready for checkout. No items are on the bill. Your current total is zero rupees. Press 7 to hear it again.',
    );
    expect(reviewTotalWords(billNow(f), false)).toBe(
      'Your basket is marked ready for checkout. No items are on the bill. Your current total is zero rupees.',
    );
    f.register.setState('CLOSED');
    for (const keyed of [true, false]) {
      expect(reviewTotalWords(billNow(f), keyed)).toBe(
        'No items are on the bill. Your current total is zero rupees.',
      );
    }
  });

  it('[F06] the update after an edit gives the total from the view it is given, and no amount from a call with no bill', () => {
    const f = facades();
    expect(reviewWithdrawnWords(billNow(f))).toBe(
      'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand one hundred forty rupees.',
    );
    expect(reviewWithdrawnWords(NO_BILL)).toBe(
      'Your basket changed after it was marked ready, so the earlier review total no longer stands. The total is unavailable right now, because this call is not connected to a bill.',
    );
  });

  it('[F06] the update said without its total, as the outcome after it gives the total, is its first sentence alone', () => {
    expect(REVIEW_WITHDRAWN).toBe(
      'Your basket changed after it was marked ready, so the earlier review total no longer stands.',
    );
  });
});

describe('[F06][F08] the end of the lane and of the checkout', () => {
  it('[F08] each reason has its own words, each saying that the call ends now and how to carry on, with no key named', () => {
    const reasons: readonly LaneEndReason[] = ['laneReset', 'laneCancelled', 'sessionEnded'];
    const said = reasons.map((reason) => laneEndedWords(reason));
    expect(said).toEqual([
      `The cashier reset this checkout, so this call will end now. ${PAIR_AGAIN}`,
      `The cashier cancelled this checkout, so this call will end now. ${PAIR_AGAIN}`,
      `The checkout session has ended, so this call will end now. ${PAIR_AGAIN}`,
    ]);
    for (const words of said) expect(words).not.toMatch(/\d/);
  });

  it('[F08] a change approved and not confirmed as the lane ends: with the item’s spoken name, "this item" when that name is blank, and no item when it is not known', () => {
    const coffee = itemOf(facades(), 'COF-I');
    expect(unconfirmedAtLaneEndWords(coffee)).toBe(
      'Your request for instant coffee was approved, but the register has not confirmed the change. Please check with the cashier.',
    );
    expect(unconfirmedAtLaneEndWords({ ...coffee, spokenName: '' })).toBe(
      'Your request for this item was approved, but the register has not confirmed the change. Please check with the cashier.',
    );
    expect(unconfirmedAtLaneEndWords(null)).toBe(
      'Your request was approved, but the register has not confirmed the change. Please check with the cashier.',
    );
  });

  it('[F06] the fixed lines, the receipt notice and the closing words, state no amount and name no key', () => {
    for (const words of [RECEIPT_OUTSTANDING, CHECKOUT_COMPLETED]) {
      expect(words).not.toMatch(/\d|rupee|paise|Press/);
    }
  });
});
