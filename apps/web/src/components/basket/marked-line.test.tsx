import {
  OPEN_REQUEST_STATUSES,
  LINE_REQUEST_KINDS,
  TERMINAL_REQUEST_STATUSES,
  type LineRequestCard,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { RegisterView } from '../../state/view.js';
import { requestCardOf } from '../requests/test-support.js';
import { BasketPanel } from './index.js';
import {
  GENERATION,
  elementsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  renderedText,
  type Rendered,
  type RenderedNode,
} from './test-support.js';

/** What a sighted cashier and a screen reader get of one basket row. */
interface Row {
  readonly className: unknown;
  /** The header's name: its text without what is hidden from a screen reader. */
  readonly header: string;
  /** The words under the item's name, for the eye only. */
  readonly under: string | null;
  /** The size cell as a screen reader reads it. */
  readonly size: string;
  /** The size cell as it is drawn. */
  readonly sizeShown: string;
}

/** A node's text without the elements that `left` picks out. */
function textWithout(node: RenderedNode, left: (element: Rendered) => boolean): string {
  if (typeof node === 'string') return node;
  if (left(node)) return '';
  return node.children.map((child) => textWithout(child, left)).join('');
}

const isAriaHidden = (element: Rendered) => element.props['aria-hidden'] === 'true';
const isForScreenReaders = (element: Rendered) => element.props.className === 'visually-hidden';

function rowsOf(view: RegisterView): Row[] {
  const elements = elementsIn(renderPanel(BasketPanel, view, recorder().actions));
  return elements
    .filter(({ type }) => type === 'tr')
    .slice(1)
    .map((row) => {
      const [header, size] = elementsIn(row.children).filter(
        ({ type }) => type === 'th' || type === 'td',
      );
      if (header === undefined || size === undefined) throw new Error('a row without cells');
      const under = elementsIn(header.children).find(isAriaHidden);
      return {
        className: row.props.className,
        header: textWithout(header, isAriaHidden),
        under: under === undefined ? null : renderedText(under),
        size: textWithout(size, isAriaHidden),
        sizeShown: textWithout(size, isForScreenReaders),
      };
    });
}

const plain = (header: string, size: string): Row => ({
  className: undefined,
  header,
  under: null,
  size,
  sizeShown: size,
});

/** The rows of the sample basket with nothing marked. */
const PLAIN_ROWS = [
  plain('Instant coffee', '200 g'),
  plain('Rice', '5 kg'),
  plain('Bread', '400 g'),
  plain('Tea', '250 g'),
];

const ASKS = {
  setQuantity: { item: 'Instant coffee', words: 'Shopper asks for 1' },
  remove: { item: 'Bread', words: 'Shopper asks to remove this' },
  priceReview: { item: 'Tea', words: 'Shopper asks for a price review' },
  discountReview: { item: 'Rice', words: 'Shopper asks for a discount review' },
} as const;

/** The plain rows, with the line of this card's item marked. */
const rowsAsked = (card: LineRequestCard) =>
  PLAIN_ROWS.map((row) => {
    const { item, words } = ASKS[card.kind];
    if (row.header !== item) return row;
    return { ...row, className: 'line-asked', under: words, size: `${row.size} (${words})` };
  });

describe('BasketPanel: the line a request is about', () => {
  it('[F09] marks no line without a request', () => {
    expect(rowsOf(liveView())).toEqual(PLAIN_ROWS);
  });

  it.each(LINE_REQUEST_KINDS)(
    '[F09] %s: only its line is marked; the row header keeps the name of the item, and the words follow the size',
    (kind) => {
      const card = requestCardOf({ kind });
      expect(rowsOf(liveView({ cards: [card] }))).toEqual(rowsAsked(card));
    },
  );

  it.each(OPEN_REQUEST_STATUSES)('[F09] the mark stands while the request is %s', (status) => {
    const card = requestCardOf({ status });
    expect(rowsOf(liveView({ cards: [card] }))).toEqual(rowsAsked(card));
  });

  it.each(TERMINAL_REQUEST_STATUSES)(
    '[F09] a %s request leaves no words, and only VERIFIED lets the line fade',
    (status) => {
      const rows = PLAIN_ROWS.map((row) =>
        status === 'VERIFIED' && row.header === 'Instant coffee'
          ? { ...row, className: 'line-settled' }
          : row,
      );
      expect(rowsOf(liveView({ cards: [requestCardOf({ status })] }))).toEqual(rows);
    },
  );

  it('[F09] a new request on a line just verified marks it, with no fade', () => {
    const verified = requestCardOf({ requestId: 'request-first', status: 'VERIFIED' });
    const next = requestCardOf({ requestId: 'request-next' });
    expect(rowsOf(liveView({ cards: [verified, next] }))).toEqual(rowsAsked(next));
  });

  it('[F09] a request of an earlier basket marks no line', () => {
    const card = requestCardOf({ generation: GENERATION - 1, status: 'UNCERTAIN' });
    expect(rowsOf(liveView({ cards: [card] }))).toEqual(PLAIN_ROWS);
  });

  it('[F09] the mark is not announced: the table holds no live region', () => {
    const html = markup(BasketPanel, liveView({ cards: [requestCardOf()] }));
    expect(html).toContain('Shopper asks for 1');
    expect(html).not.toMatch(/role="(status|alert|log)"|aria-live/);
  });
});
