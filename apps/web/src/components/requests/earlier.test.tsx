import {
  LINE_REQUEST_KINDS,
  TERMINAL_REQUEST_STATUSES,
  type RequestCard,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW, type RegisterView } from '../../state/view.js';
import {
  PHASES_NOT_LIVE,
  elementsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  renderedText,
  textOf,
} from '../basket/test-support.js';
import { cardLabel, divideCards, isOpen, requestText, statusText } from './cards.js';
import { NO_EARLIER_TEXT } from './earlier.js';
import { EarlierRequestsPanel, RequestPanel } from './index.js';
import { requestCardOf } from './test-support.js';

/** A request with this ID and status, of the kinds in turn. */
const request = (id: number, status: RequestStatus): RequestCard =>
  requestCardOf({
    requestId: `req-${id}`,
    kind: LINE_REQUEST_KINDS[id % LINE_REQUEST_KINDS.length] ?? 'setQuantity',
    status,
  });

const ids = (cards: readonly RequestCard[]): string[] => cards.map((card) => card.requestId);

/** The current and the earlier requests of these cards, by ID. */
const divided = (cards: readonly RequestCard[]) => {
  const { current, earlier } = divideCards(cards);
  return { current: ids(current), earlier: ids(earlier) };
};

const treeOf = (view: RegisterView) =>
  elementsIn(renderPanel(EarlierRequestsPanel, view, recorder().actions));

/** The text of each entry, in order. */
const entries = (view: RegisterView): string[] =>
  treeOf(view)
    .filter((element) => element.type === 'li')
    .map(renderedText);

describe('the current request and the earlier ones', () => {
  it('[F09] with no request, neither has any; one request is current, open or closed', () => {
    expect(divided([])).toEqual({ current: [], earlier: [] });
    for (const status of ['QUEUED', 'DISCUSS', 'VERIFIED', 'DECLINED'] as const) {
      expect(divided([request(1, status)]), status).toEqual({ current: ['req-1'], earlier: [] });
    }
  });

  it('[F09] the newest is current while it is open and once it has closed; the closed ones before it are earlier, newest first', () => {
    const before = [request(1, 'VERIFIED'), request(2, 'DECLINED'), request(3, 'EXPIRED')];
    for (const status of ['DELIVERED', 'APPROVED_PENDING', 'VERIFIED', 'WITHDRAWN'] as const) {
      expect(divided([...before, request(4, status)]), status).toEqual({
        current: ['req-4'],
        earlier: ['req-3', 'req-2', 'req-1'],
      });
    }
  });

  it('[F09] an older request that is still open is current too, above the newest, open or closed', () => {
    for (const status of ['DELIVERED', 'STALE'] as const) {
      const cards = [request(1, 'DECLINED'), request(2, 'UNCERTAIN'), request(3, 'VERIFIED')];
      expect(divided([...cards, request(4, status)]), status).toEqual({
        current: ['req-2', 'req-4'],
        earlier: ['req-3', 'req-1'],
      });
    }
  });

  it('[F09] of twenty requests one is current and nineteen are earlier, each once, and the cards given stay as they were', () => {
    const cards = Array.from({ length: 20 }, (_, index) => request(index + 1, 'DECLINED'));
    const order = ids(cards);
    const { current, earlier } = divided(cards);
    expect(current).toEqual(['req-20']);
    expect(earlier).toEqual(order.slice(0, 19).reverse());
    expect(ids(cards)).toEqual(order);
    expect(divideCards(cards).earlier.some(isOpen)).toBe(false);
  });

  it('[F09] each request is one element on the page, in one of the two sections, however they are divided', () => {
    const cards = [request(1, 'DECLINED'), request(2, 'UNCERTAIN'), request(3, 'VERIFIED')];
    for (const status of ['QUEUED', 'REVIEWED_NO_CHANGE'] as const) {
      const view = liveView({ cards: [...cards, request(4, status)] });
      const items = [RequestPanel, EarlierRequestsPanel].map(
        (panel) =>
          elementsIn(renderPanel(panel, view, recorder().actions)).filter(
            (element) => element.type === 'li',
          ).length,
      );
      expect(items, status).toEqual([2, 2]);
    }
  });
});

describe('Earlier requests', () => {
  it('[F09] says of each request in one entry the item, what was asked and how it ended, newest first', () => {
    const cards = [
      requestCardOf({ requestId: 'req-1', status: 'VERIFIED' }),
      requestCardOf({ requestId: 'req-2', kind: 'remove', status: 'DECLINED' }),
      requestCardOf({ requestId: 'req-3', kind: 'priceReview', status: 'REVIEWED_NO_CHANGE' }),
      requestCardOf({ requestId: 'req-4', kind: 'discountReview', status: 'EXPIRED' }),
      requestCardOf({ requestId: 'req-5' }),
    ];
    expect(entries(liveView({ cards }))).toEqual([
      'Rice, 5 kg. Check for a discount: the catalog offers ₹40.00 off. Expired: not approved within 2 minutes.',
      'Tea, 250 g. Review the price against the catalog. Reviewed, no change.',
      'Bread, 400 g. Remove the item: quantity from 1 to 0. Declined.',
      'Instant coffee, 200 g. Change the quantity from 2 to 1. Verified: the register shows the approved change.',
    ]);
  });

  it('[F09] words every way a request can end as its card did, and sets the item in bold', () => {
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of TERMINAL_REQUEST_STATUSES) {
        const where = `${kind} ${status}`;
        const card = requestCardOf({ requestId: 'req-old', kind, status });
        const view = liveView({ cards: [card, requestCardOf({ requestId: 'req-new' })] });
        expect(entries(view), where).toEqual([
          `${cardLabel(card)}. ${requestText(card)}. ${statusText(card)}`,
        ]);
        const bold = treeOf(view).filter((element) => element.type === 'strong');
        expect(bold.map(renderedText), where).toEqual([`${cardLabel(card)}.`]);
      }
    }
  });

  it('[F09] is not empty of words: it says that a closed request moves here, until one has', () => {
    const text = 'None on this page. A closed request moves here when the next one arrives.';
    expect(NO_EARLIER_TEXT).toBe(text);
    for (const view of [
      INITIAL_VIEW,
      liveView(),
      liveView({ cards: [request(1, 'DELIVERED')] }),
      liveView({ cards: [request(1, 'VERIFIED')] }),
      liveView({ cards: [request(1, 'UNCERTAIN'), request(2, 'DELIVERED')] }),
    ]) {
      expect(markup(EarlierRequestsPanel, view)).toBe(`<p class="register-note">${text}</p>`);
    }
  });

  it('[T16] has no control, heading, live region, handler or tab stop, in every phase', () => {
    const cards = Array.from({ length: 20 }, (_, index) => request(index + 1, 'DECLINED'));
    for (const phase of ['live', ...PHASES_NOT_LIVE] as const) {
      const view = liveView({ phase, cards });
      expect(entries(view), phase).toHaveLength(19);
      const html = markup(EarlierRequestsPanel, view);
      expect(html, phase).not.toMatch(
        /<(?:button|input|label|a|summary|details|h[1-6])[\s>]|role=|aria-|tabindex|style=/i,
      );
      expect(html.match(/<ol /g), phase).toHaveLength(1);
      for (const element of treeOf(view)) {
        expect(
          Object.keys(element.props).filter((prop) => /^on[A-Z]/.test(prop)),
          phase,
        ).toEqual([]);
      }
    }
  });

  it('[T15][T16] shows an item name and size that contain markup as text, and never a transcript', () => {
    const card = requestCardOf({
      requestId: 'req-old',
      kind: 'remove',
      status: 'DECLINED',
      itemName: '<img src=x onerror=alert(1)>Bread',
      size: '<i class="injected">400 g</i>',
    });
    const html = markup(
      EarlierRequestsPanel,
      liveView({ cards: [card, requestCardOf({ requestId: 'req-new' })] }),
    );
    expect(html).not.toMatch(/<img|<i |class="injected"/);
    expect(textOf(html)).toBe(
      '<img src=x onerror=alert(1)>Bread, <i class="injected">400 g</i>. Remove the item: quantity from 1 to 0. Declined.',
    );
    expect(html.toLowerCase()).not.toContain('transcript');
  });
});
