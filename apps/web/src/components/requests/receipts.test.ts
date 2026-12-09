import { REQUEST_STATUSES, type RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { GENERATION, asSent, recorder } from '../basket/test-support.js';
import { createCardReceipts } from './receipts.js';
import { fakeFrames, requestCardOf, sameCardAgain } from './test-support.js';

/** The receipt for this card. */
const receiptFor = (card: RequestCard) => ({
  type: 'CardRendered',
  generation: card.generation,
  requestId: card.requestId,
  requestVersion: card.requestVersion,
});

function setUp() {
  const frames = fakeFrames();
  const receipts = createCardReceipts(frames);
  const { actions, sent } = recorder();
  /** Lets `count` animation frames pass. */
  const pass = (count: number) => {
    for (let index = 0; index < count; index += 1) frames.frame();
  };
  return { frames, receipts, actions, sent, pass };
}

describe('render receipts', () => {
  it("[T07] sends CardRendered for a painted QUEUED card only after paint, with the card's generation, request ID and request version", () => {
    const { receipts, actions, sent, pass } = setUp();
    const card = requestCardOf({ status: 'QUEUED', requestVersion: 3 });
    receipts.show([card], actions);
    expect(sent).toEqual([]);
    pass(1);
    // The first frame runs before the paint that shows the card.
    expect(sent).toEqual([]);
    pass(1);
    expect(sent).toEqual([
      {
        type: 'CardRendered',
        generation: GENERATION,
        requestId: card.requestId,
        requestVersion: 3,
      },
    ]);
    pass(5);
    expect(sent).toHaveLength(1);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[T07] sends one receipt per painted card, however often the panel shows it again', () => {
    const { frames, receipts, actions, sent, pass } = setUp();
    const card = requestCardOf();
    const other = requestCardOf({ requestId: 'req-other', status: 'DECLINED' });
    receipts.show([card], actions);
    receipts.show([card], actions);
    pass(1);
    receipts.show([other, card], actions);
    pass(1);
    expect(sent).toEqual([receiptFor(card)]);
    receipts.show([other, card], actions);
    pass(2);
    expect(sent).toEqual([receiptFor(card)]);
    expect(frames.waiting()).toBe(0);
  });

  it('[T07] sends no receipt for a card replaced or cleared before it was painted', () => {
    const replaced = setUp();
    const card = requestCardOf({ requestVersion: 1 });
    replaced.receipts.show([card], replaced.actions);
    replaced.pass(1);
    replaced.receipts.show(
      [requestCardOf({ requestVersion: 2, status: 'WITHDRAWN' })],
      replaced.actions,
    );
    replaced.pass(3);
    expect(replaced.sent).toEqual([]);
    expect(replaced.frames.waiting()).toBe(0);

    // Replaced by the same card arriving again: only the object painted last gets a receipt.
    const redelivered = setUp();
    const again = sameCardAgain(card);
    redelivered.receipts.show([card], redelivered.actions);
    redelivered.pass(1);
    redelivered.receipts.show([again], redelivered.actions);
    redelivered.pass(1);
    expect(redelivered.sent).toEqual([]);
    redelivered.pass(1);
    expect(redelivered.sent).toEqual([receiptFor(again)]);

    // Cleared by the first snapshot of a new connection.
    const cleared = setUp();
    cleared.receipts.show([card], cleared.actions);
    cleared.receipts.show([], cleared.actions);
    cleared.pass(3);
    expect(cleared.sent).toEqual([]);
  });

  it('[T07] sends no receipt for a card in any status but QUEUED', () => {
    for (const status of REQUEST_STATUSES.filter((each) => each !== 'QUEUED')) {
      const { receipts, actions, sent, frames, pass } = setUp();
      receipts.show([requestCardOf({ status })], actions);
      expect(frames.waiting(), status).toBe(0);
      pass(3);
      expect(sent, status).toEqual([]);
    }
  });

  it('[T07] sends a receipt again for a QUEUED card re-sent after a reconnect', () => {
    const { receipts, actions, sent, pass } = setUp();
    const card = requestCardOf({ requestVersion: 2 });
    receipts.show([card], actions);
    pass(2);
    expect(sent).toEqual([receiptFor(card)]);
    // The connection drops; the first snapshot after the reconnect clears the cards, and the
    // server sends the open card again.
    receipts.show([], actions);
    const resent = sameCardAgain(card);
    receipts.show([resent], actions);
    pass(2);
    expect(sent).toEqual([receiptFor(card), receiptFor(resent)]);
    // A card that moved on while the connection was down is not QUEUED, and gets none.
    receipts.show([], actions);
    receipts.show([requestCardOf({ requestVersion: 3, status: 'DELIVERED' })], actions);
    pass(2);
    expect(sent).toHaveLength(2);
  });

  it("[T07] gives one receipt per painted card under StrictMode's mount, unmount and mount", () => {
    // The panel's effects in development: show, then the simulated unmount stops, then show again.
    for (const framesBeforeUnmount of [0, 1]) {
      const { receipts, actions, sent, frames, pass } = setUp();
      const card = requestCardOf();
      receipts.show([card], actions);
      pass(framesBeforeUnmount);
      receipts.stop();
      expect(frames.waiting(), `${framesBeforeUnmount}`).toBe(0);
      receipts.show([card], actions);
      pass(3);
      expect(sent, `${framesBeforeUnmount}`).toEqual([receiptFor(card)]);
    }
    // A mount after the receipt was sent sends no second one.
    const { receipts, actions, sent, pass } = setUp();
    const card = requestCardOf();
    receipts.show([card], actions);
    pass(2);
    receipts.stop();
    receipts.show([card], actions);
    pass(3);
    expect(sent).toEqual([receiptFor(card)]);
  });

  it('[T07] sends nothing once the panel unmounts', () => {
    const { receipts, actions, sent, frames, pass } = setUp();
    receipts.show([requestCardOf()], actions);
    pass(1);
    receipts.stop();
    pass(3);
    expect(sent).toEqual([]);
    expect(frames.waiting()).toBe(0);
  });

  it('[T07] keeps a waiting receipt while other cards arrive, and sends each after its own paint', () => {
    const { receipts, actions, sent, pass } = setUp();
    const first = requestCardOf({ requestId: 'req-first' });
    const second = requestCardOf({ requestId: 'req-second', kind: 'remove' });
    receipts.show([first], actions);
    pass(1);
    receipts.show([first, second], actions);
    pass(1);
    expect(sent).toEqual([receiptFor(first)]);
    pass(1);
    expect(sent).toEqual([receiptFor(first), receiptFor(second)]);
  });
});
