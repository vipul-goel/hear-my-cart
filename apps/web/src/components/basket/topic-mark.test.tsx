import {
  LINE_TOPICS,
  REQUEST_TOPICS,
  TOPIC_REQUEST_STATUSES,
  isOpenRequestStatus,
  type RequestCard,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { RegisterView } from '../../state/view.js';
import {
  ADDITION_STATUSES,
  additionCardOf,
  lineTopicCardOf,
  plainTopicCardOf,
  requestCardOf,
} from '../requests/test-support.js';
import { askOfLine, askText, isLineVerified } from './asks.js';
import { BasketPanel } from './index.js';
import {
  BREAD_LINE,
  COFFEE_LINE,
  FILTER_COFFEE,
  GENERATION,
  RICE_LINE,
  SAMPLE_BASKET,
  TEA,
  TEA_LINE,
  basketOf,
  lineOf,
  liveView,
  markup,
} from './test-support.js';

/*
 * The bill while an addition or a topic for the cashier is open: a topic about an item marks the
 * item's line as the other requests do; an addition and a topic alone name no line and mark none.
 */

/** What the line says of each topic about it. */
const WORDS = {
  itemQuestion: 'Shopper has a question about this',
  itemReplacement: 'Shopper asks for a different one',
} as const;

const OTHER_LINES = [COFFEE_LINE, RICE_LINE, BREAD_LINE];

const marked = (view: RegisterView) =>
  SAMPLE_BASKET.lines.map(({ lineId }) => lineId).filter((id) => askOfLine(view, id) !== null);

const PLAIN = markup(BasketPanel, liveView());

describe('the line a topic is about', () => {
  it.each(LINE_TOPICS)(
    '[F09] %s: an open one marks its own line and no other, with its words under the name and after the size',
    (topic) => {
      for (const status of TOPIC_REQUEST_STATUSES) {
        const card = lineTopicCardOf(topic, { status });
        const view = liveView({ cards: [card] });
        const html = markup(BasketPanel, view);
        if (!isOpenRequestStatus(status)) {
          expect(marked(view), status).toEqual([]);
          expect(html, status).toBe(PLAIN);
          continue;
        }
        expect(marked(view), status).toEqual([TEA_LINE.lineId]);
        expect(askText(card), status).toBe(WORDS[topic]);
        expect(html.match(/<tr class="line-asked">/g), status).toHaveLength(1);
        expect(html, status).toContain(
          `<tr class="line-asked"><th scope="row">Tea<span class="line-ask" aria-hidden="true">${WORDS[topic]}</span></th><td data-label="Size">250 g<span class="visually-hidden"> (${WORDS[topic]})</span></td>`,
        );
      }
    },
  );

  it('[F09] the mark stands when the line changes, and goes with the line when it is taken off the bill', () => {
    const cards = [lineTopicCardOf('itemReplacement', { status: 'DELIVERED' })];
    const more = lineOf(TEA, { lineId: TEA_LINE.lineId, version: 9, quantity: 4 });
    const changed = liveView({ basket: basketOf({ lines: [...OTHER_LINES, more] }), cards });
    expect(markup(BasketPanel, changed)).toContain(WORDS.itemReplacement);
    const none = lineOf(TEA, { lineId: TEA_LINE.lineId, version: 10, quantity: 0 });
    const removed = liveView({ basket: basketOf({ lines: [...OTHER_LINES, none] }), cards });
    expect(markup(BasketPanel, removed)).not.toMatch(/line-asked|Shopper/);
  });

  it('[F09] a topic of an earlier basket marks nothing, even with the same line ID', () => {
    const card = lineTopicCardOf('itemQuestion', { generation: GENERATION - 1 });
    expect(marked(liveView({ cards: [card] }))).toEqual([]);
  });

  it('[F09] a topic that is done never lets the line fade as a verified one, and ends the fade of an earlier request on it', () => {
    const done = lineTopicCardOf('itemQuestion', { status: 'REVIEWED_NO_CHANGE' });
    expect(isLineVerified(liveView({ cards: [done] }), TEA_LINE.lineId)).toBe(false);
    const coffee = requestCardOf({ status: 'VERIFIED' });
    expect(isLineVerified(liveView({ cards: [coffee, done] }), COFFEE_LINE.lineId)).toBe(true);
    const onCoffee = lineTopicCardOf('itemQuestion', { lineId: COFFEE_LINE.lineId });
    expect(isLineVerified(liveView({ cards: [coffee, onCoffee] }), COFFEE_LINE.lineId)).toBe(false);
  });
});

describe('a request that names no line', () => {
  it('[F09] an addition and a topic alone leave the bill as it is, in every status', () => {
    const cards: readonly RequestCard[] = [
      ...ADDITION_STATUSES.map((status) => additionCardOf({ status })),
      ...REQUEST_TOPICS.flatMap((topic) =>
        TOPIC_REQUEST_STATUSES.map((status) => plainTopicCardOf(topic, { status })),
      ),
    ];
    for (const card of cards) {
      const view = liveView({ cards: [card] });
      expect(marked(view), card.status).toEqual([]);
      expect(markup(BasketPanel, view), card.status).toBe(PLAIN);
    }
  });

  it('[F09] the new line of a verified addition is a line like any other', () => {
    const added = lineOf(FILTER_COFFEE, { lineId: 'line-added', version: 1, quantity: 1 });
    const basket = basketOf({ lines: [...SAMPLE_BASKET.lines, added] });
    const view = liveView({ basket, cards: [additionCardOf({ status: 'VERIFIED' })] });
    expect(isLineVerified(view, added.lineId)).toBe(false);
    expect(markup(BasketPanel, view)).not.toMatch(/line-asked|line-settled/);
  });
});
