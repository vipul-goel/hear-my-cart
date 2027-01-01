import {
  OPEN_REQUEST_STATUSES,
  LINE_REQUEST_KINDS,
  REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  VERIFIED_ORIGINS,
  type RequestCard,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW } from '../../state/view.js';
import { requestCardOf } from '../requests/test-support.js';
import { askOfLine, askText, isLineVerified } from './asks.js';
import {
  BREAD_LINE,
  COFFEE_LINE,
  GENERATION,
  INSTANT_COFFEE,
  PHASES_NOT_LIVE,
  RICE_LINE,
  SAMPLE_BASKET,
  TEA_LINE,
  basketOf,
  lineOf,
  liveView,
} from './test-support.js';

const COFFEE = COFFEE_LINE.lineId;

/** The line that the fixture card of each kind names. */
const LINE_OF_KIND = {
  setQuantity: COFFEE_LINE,
  remove: BREAD_LINE,
  priceReview: TEA_LINE,
  discountReview: RICE_LINE,
} as const;

/** The lines, of the sample basket, for which the function gives something. */
const linesWhere = (test: (lineId: typeof COFFEE) => boolean) =>
  SAMPLE_BASKET.lines.map((line) => line.lineId).filter(test);

describe('askText', () => {
  it('[F09] says what the shopper asks of the line, for each kind of request', () => {
    expect(LINE_REQUEST_KINDS.map((kind) => [kind, askText(requestCardOf({ kind }))])).toEqual(
      expect.arrayContaining([
        ['setQuantity', 'Shopper asks for 1'],
        ['remove', 'Shopper asks to remove this'],
        ['priceReview', 'Shopper asks for a price review'],
        ['discountReview', 'Shopper asks for a discount review'],
      ]),
    );
    expect(LINE_REQUEST_KINDS).toHaveLength(4);
  });

  it('[F09] gives the requested quantity, not the one on the bill', () => {
    const card = requestCardOf({ existingQuantity: 2, requestedQuantity: 12 });
    expect(askText(card)).toBe('Shopper asks for 12');
  });

  it('[F09] a discount review without an offer has the same words', () => {
    const card = requestCardOf({ kind: 'discountReview', offerDiscountPaise: null });
    expect(askText(card)).toBe('Shopper asks for a discount review');
  });

  it('[F09] a quantity request without a quantity claims no number', () => {
    const card: RequestCard = { ...requestCardOf(), requestedQuantity: null };
    expect(askText(card)).toBe('Shopper asks to change the quantity');
  });
});

describe('askOfLine', () => {
  it.each(LINE_REQUEST_KINDS)(
    '[F09] an open %s request marks its own line and no other',
    (kind) => {
      const card = requestCardOf({ kind });
      const view = liveView({ cards: [card] });
      expect(askOfLine(view, LINE_OF_KIND[kind].lineId)).toBe(card);
      expect(linesWhere((lineId) => askOfLine(view, lineId) !== null)).toEqual([
        LINE_OF_KIND[kind].lineId,
      ]);
    },
  );

  it.each(OPEN_REQUEST_STATUSES)('[F09] a %s request marks its line', (status) => {
    const card = requestCardOf({ status });
    expect(askOfLine(liveView({ cards: [card] }), COFFEE)).toBe(card);
  });

  it.each(TERMINAL_REQUEST_STATUSES)('[F09] a %s request marks nothing', (status) => {
    const view = liveView({ cards: [requestCardOf({ status })] });
    expect(linesWhere((lineId) => askOfLine(view, lineId) !== null)).toEqual([]);
  });

  it('[F09] the oldest open request on the line gives the mark', () => {
    const closed = requestCardOf({ requestId: 'request-closed', status: 'DECLINED' });
    const older = requestCardOf({ requestId: 'request-older', status: 'DISCUSS' });
    const newer = requestCardOf({ requestId: 'request-newer', requestedQuantity: 3 });
    expect(askOfLine(liveView({ cards: [closed, older, newer] }), COFFEE)).toBe(older);
    expect(askOfLine(liveView({ cards: [newer, closed, older] }), COFFEE)).toBe(newer);
  });

  it('[F09] an open request of an earlier or later basket marks nothing, even with the same line ID', () => {
    for (const generation of [GENERATION - 1, GENERATION + 1]) {
      const view = liveView({ cards: [requestCardOf({ generation, status: 'UNCERTAIN' })] });
      expect(askOfLine(view, COFFEE)).toBeNull();
    }
  });

  it('[F09] a request that closed while the page was disconnected marks nothing', () => {
    const view = liveView({ closedWhileDisconnected: [requestCardOf()] });
    expect(askOfLine(view, COFFEE)).toBeNull();
  });

  it('[F09] nothing is marked without a card or without a basket', () => {
    expect(askOfLine(liveView(), COFFEE)).toBeNull();
    expect(askOfLine(INITIAL_VIEW, COFFEE)).toBeNull();
    expect(askOfLine(liveView({ basket: null, cards: [requestCardOf()] }), COFFEE)).toBeNull();
  });

  it.each(PHASES_NOT_LIVE)('[F09] the mark stays with the card shown in phase %s', (phase) => {
    const card = requestCardOf();
    expect(askOfLine(liveView({ phase, cards: [card] }), COFFEE)).toBe(card);
  });
});

describe('isLineVerified', () => {
  it.each(REQUEST_STATUSES)('[F09] a %s request: true only when it is VERIFIED', (status) => {
    const view = liveView({ cards: [requestCardOf({ status })] });
    expect(linesWhere((lineId) => isLineVerified(view, lineId))).toEqual(
      status === 'VERIFIED' ? [COFFEE] : [],
    );
  });

  it.each(VERIFIED_ORIGINS)('[F09] true for a request verified with origin %s', (origin) => {
    const view = liveView({ cards: [requestCardOf({ status: 'VERIFIED', origin })] });
    expect(isLineVerified(view, COFFEE)).toBe(true);
  });

  it("[F09] the line's next request ends it, and only that request's own verification brings it back", () => {
    const first = requestCardOf({ requestId: 'request-first', status: 'VERIFIED' });
    for (const status of REQUEST_STATUSES) {
      const next = requestCardOf({ requestId: 'request-next', status });
      const view = liveView({ cards: [first, next] });
      expect(isLineVerified(view, COFFEE), status).toBe(status === 'VERIFIED');
    }
  });

  it('[F09] false while an older request on the line is still open', () => {
    const older = requestCardOf({ requestId: 'request-older', status: 'UNCERTAIN' });
    const newer = requestCardOf({ requestId: 'request-newer', status: 'VERIFIED' });
    expect(isLineVerified(liveView({ cards: [older, newer] }), COFFEE)).toBe(false);
  });

  it('[F09] a request on another line changes nothing on this one', () => {
    const verified = requestCardOf({ status: 'VERIFIED' });
    const other = requestCardOf({ kind: 'discountReview' });
    const view = liveView({ cards: [verified, other] });
    expect(isLineVerified(view, COFFEE)).toBe(true);
    expect(isLineVerified(view, RICE_LINE.lineId)).toBe(false);
  });

  it('[F09] false for a line with quantity zero, for one not in the basket and without a basket', () => {
    const cards = [requestCardOf({ status: 'VERIFIED' })];
    const removed = lineOf(INSTANT_COFFEE, { lineId: COFFEE, version: 6, quantity: 0 });
    const gone = basketOf({ lines: [removed, BREAD_LINE] });
    expect(isLineVerified(liveView({ basket: gone, cards }), COFFEE)).toBe(false);
    const without = basketOf({ lines: [BREAD_LINE] });
    expect(isLineVerified(liveView({ basket: without, cards }), COFFEE)).toBe(false);
    expect(isLineVerified(liveView({ basket: null, cards }), COFFEE)).toBe(false);
  });

  it('[F09] the item scanned again after a removal is another line and is not the verified one', () => {
    const removed = lineOf(INSTANT_COFFEE, { lineId: COFFEE, version: 6, quantity: 0 });
    const again = lineOf(INSTANT_COFFEE, { lineId: 'line-again', version: 1, quantity: 1 });
    const view = liveView({
      basket: basketOf({ lines: [removed, again] }),
      cards: [requestCardOf({ kind: 'setQuantity', status: 'VERIFIED' })],
    });
    expect(isLineVerified(view, COFFEE)).toBe(false);
    expect(isLineVerified(view, again.lineId)).toBe(false);
  });

  it('[F09] false after a reconnect cleared the cards, and for a request of an earlier basket', () => {
    expect(isLineVerified(liveView({ cards: [] }), COFFEE)).toBe(false);
    const earlier = requestCardOf({ status: 'VERIFIED', generation: GENERATION - 1 });
    expect(isLineVerified(liveView({ cards: [earlier] }), COFFEE)).toBe(false);
  });
});
