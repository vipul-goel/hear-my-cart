import {
  EXPIRED_REASONS,
  FAILED_REASONS,
  OPEN_REQUEST_STATUSES,
  LINE_REQUEST_KINDS,
  REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  VERIFIED_ORIGINS,
  type RequestCard,
  type LineRequestKind,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { RegisterScreen } from '../../App.js';
import {
  INITIAL_VIEW,
  type Panel,
  type RegisterView,
  type SessionPhase,
} from '../../state/view.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  SAMPLE_BASKET,
  TEA,
  asSent,
  basketOf,
  click,
  controlsIn,
  elementsIn,
  lineOf,
  liveView,
  markup,
  recorder,
  renderPanel,
  renderedText,
  textOf,
  type Rendered,
} from '../basket/test-support.js';
import {
  EXPIRED_WORDS,
  FAILED_WORDS,
  ORIGIN_WORDS,
  STATUS_WORDS,
  cardControls,
  cardLabel,
  controlName,
  isNewRequest,
  openCards,
  otherStatusText,
  requestText,
  statusText,
} from './cards.js';
import { CHIME_LABEL, CHIME_NOTE } from './chime-setting.js';
import { NOT_LIVE_NOTE, NO_REQUESTS_TEXT } from './content.js';
import { ChimeSetting, RequestPanel } from './index.js';
import { ACTIONS_BY_KIND, requestCardOf } from './test-support.js';

/** The chime setting as given, as a panel the test helpers can render. */
function chimePanel(on = true, onChange: (on: boolean) => void = () => undefined): Panel {
  return function Chime() {
    return <ChimeSetting on={on} onChange={onChange} />;
  };
}

/** The rendered tree of the panel. */
const treeOf = (view: RegisterView, actions = recorder().actions) =>
  renderPanel(RequestPanel, view, actions);

/** Each card's list item, in order. */
function cardItems(view: RegisterView, actions = recorder().actions): Rendered[] {
  return elementsIn(treeOf(view, actions)).filter(
    (element) => element.type === 'li' && String(element.props.className).includes('request-card'),
  );
}

function onlyCard(view: RegisterView, actions = recorder().actions): Rendered {
  const items = cardItems(view, actions);
  expect(items).toHaveLength(1);
  const [item] = items;
  if (item === undefined) throw new Error('no card');
  return item;
}

/** A card's heading text. */
function headingOf(item: Rendered): string {
  const heading = elementsIn([item]).find((element) => element.type === 'h3');
  if (heading === undefined) throw new Error('no heading');
  return renderedText(heading);
}

/** A card's facts: each term with its description. */
function factsOf(item: Rendered): Record<string, string> {
  const facts: Record<string, string> = {};
  let term = '';
  for (const element of elementsIn([item])) {
    if (element.type === 'dt') term = renderedText(element);
    if (element.type === 'dd') facts[term] = renderedText(element);
  }
  return facts;
}

const namesOf = (item: Rendered) =>
  controlsIn([item]).map((control) => [control.name, control.disabled]);

/** The text of the unresolved marker, or null when there is none. */
function markerText(view: RegisterView): string | null {
  const tree = treeOf(view);
  const marker = elementsIn(tree).find(
    (element) => element.props.className === 'request-unresolved',
  );
  if (marker === undefined) return null;
  expect(currentIn(tree).children[0], 'the marker is at the top of its block').toBe(marker);
  return renderedText(marker);
}

/** The block of the current request, which is there in every state, last in the panel. */
function currentIn(tree: ReturnType<typeof treeOf>): Rendered {
  const last = tree.at(-1);
  if (last === undefined || typeof last === 'string') throw new Error('no current request block');
  expect(last.props.className).toBe('request-current');
  return last;
}

/** A closed card of each terminal status, with every reason and origin. */
function closedCards(kind: LineRequestKind): RequestCard[] {
  return [
    ...EXPIRED_REASONS.map((expiredReason) =>
      requestCardOf({ kind, status: 'EXPIRED', expiredReason }),
    ),
    ...FAILED_REASONS.map((failedReason) =>
      requestCardOf({ kind, status: 'FAILED', failedReason }),
    ),
    ...VERIFIED_ORIGINS.map((origin) => requestCardOf({ kind, status: 'VERIFIED', origin })),
    requestCardOf({ kind, status: 'STALE' }),
    requestCardOf({ kind, status: 'DECLINED' }),
    requestCardOf({ kind, status: 'WITHDRAWN' }),
    requestCardOf({ kind, status: 'REVIEWED_NO_CHANGE' }),
  ];
}

/** The tea line after another scan while a request is open. */
const TEA_SCANNED_AGAIN = lineOf(TEA, { lineId: 'line-tea', version: 4, quantity: 2 });

const commandOf = (card: RequestCard, type: string) => ({
  type,
  generation: card.generation,
  requestId: card.requestId,
  requestVersion: card.requestVersion,
});

describe('requests that closed while the register was disconnected', () => {
  const NOTICE = (item: string) =>
    `The request for ${item} closed while the register was disconnected. This page was not told how. Check the basket.`;
  const coffee = requestCardOf({ requestId: 'req-coffee', status: 'DELIVERED' });
  const bread = requestCardOf({ requestId: 'req-bread', kind: 'remove', status: 'DELIVERED' });

  /** The text of each notice, in order. */
  const notices = (view: RegisterView) =>
    elementsIn(treeOf(view))
      .filter((element) => element.props.className === 'request-closed')
      .map(renderedText);

  it('[F09] says for which item, and nothing about how it closed, with no control and no card', () => {
    const view = liveView({ cards: [], closedWhileDisconnected: [coffee] });
    expect(notices(view)).toEqual([NOTICE('Instant coffee, 200 g')]);
    expect(cardItems(view)).toEqual([]);
    const text = textOf(markup(RequestPanel, view));
    expect(text).not.toContain(NO_REQUESTS_TEXT);
    for (const words of Object.values(STATUS_WORDS)) expect(text).not.toContain(words);
    expect(controlsIn(treeOf(view))).toEqual([]);
    // With nothing closed and no card, the panel says there are no requests.
    expect(textOf(markup(RequestPanel, liveView()))).toContain(NO_REQUESTS_TEXT);
  });

  it('[F09] says each of two, beside the cards that are still there, and stays while the lane is not live', () => {
    const rice = requestCardOf({
      requestId: 'req-rice',
      kind: 'discountReview',
      status: 'DELIVERED',
    });
    for (const phase of ['live', 'reconnecting'] as const) {
      const view = liveView({ phase, cards: [rice], closedWhileDisconnected: [coffee, bread] });
      expect(notices(view), phase).toEqual([
        NOTICE('Instant coffee, 200 g'),
        NOTICE('Bread, 400 g'),
      ]);
      expect(cardItems(view).map(headingOf), phase).toEqual(['Rice, 5 kg']);
    }
  });

  it('[F09] stands above the current request and outside its block, with no request, an open one and a closed one', () => {
    const classes = (nodes: Rendered['children']) =>
      nodes.map((node) => (typeof node === 'string' ? node : node.props.className));
    const states: readonly (readonly [readonly RequestCard[], readonly string[]])[] = [
      [[], []],
      [[requestCardOf({ status: 'DELIVERED' })], ['request-unresolved', 'request-list']],
      [[requestCardOf({ status: 'DECLINED' })], ['request-list']],
    ];
    for (const [cards, parts] of states) {
      const tree = treeOf(liveView({ cards, closedWhileDisconnected: [coffee, bread] }));
      expect(classes(tree)).toEqual(['request-closed', 'request-closed', 'request-current']);
      expect(classes(currentIn(tree).children)).toEqual(parts);
    }
    // Without such a line the block is all there is, and with no request it says so.
    const empty = treeOf(liveView());
    expect(classes(empty)).toEqual(['request-current']);
    expect(classes(currentIn(empty).children)).toEqual(['request-empty']);
  });

  it('[T16] is plain text in the page, not a toast or a second live region', () => {
    const html = markup(RequestPanel, liveView({ closedWhileDisconnected: [coffee] }));
    expect(html).toContain(`<p class="request-closed">${NOTICE('Instant coffee, 200 g')}</p>`);
    expect(html).not.toContain('role=');
    expect(html).not.toContain('aria-live');
  });
});

describe('RequestPanel', () => {
  it('[T07][F06] shows a quantity card with item and size, unit price, both quantities and status, and Change to 1, Check with shopper and Decline', () => {
    const card = requestCardOf({ status: 'DELIVERED', requestVersion: 4 });
    const { actions, sent } = recorder();
    const item = onlyCard(liveView({ cards: [card] }), actions);
    expect(headingOf(item)).toBe('Instant coffee, 200 g');
    expect(factsOf(item)).toEqual({
      'Unit price': '₹240.00',
      Request: 'Change the quantity from 2 to 1',
      Status: 'Waiting for your decision.',
    });
    expect(namesOf(item)).toEqual([
      ['Change to 1 for Instant coffee, 200 g', false],
      ['Check with shopper about Instant coffee, 200 g', false],
      ['Decline the request for Instant coffee, 200 g', false],
    ]);
    controlsIn([item]).forEach(click);
    expect(sent).toEqual([
      commandOf(card, 'ApplyRequest'),
      commandOf(card, 'Discuss'),
      commandOf(card, 'Decline'),
    ]);
    expect(
      sent.every((command) => 'requestVersion' in command && command.requestVersion === 4),
    ).toBe(true);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[T07][F06] shows a removal card with Remove and the item, and it sends ApplyRequest', () => {
    const card = requestCardOf({ kind: 'remove', status: 'DELIVERED' });
    const { actions, sent } = recorder();
    const item = onlyCard(liveView({ cards: [card] }), actions);
    expect(headingOf(item)).toBe('Bread, 400 g');
    expect(factsOf(item)).toEqual({
      'Unit price': '₹100.00',
      Request: 'Remove the item: quantity from 1 to 0',
      Status: 'Waiting for your decision.',
    });
    expect(namesOf(item)).toEqual([
      ['Remove Bread, 400 g, as requested', false],
      ['Check with shopper about Bread, 400 g', false],
      ['Decline the request for Bread, 400 g', false],
    ]);
    const [remove] = controlsIn([item]);
    if (remove === undefined) throw new Error('no Remove');
    click(remove);
    expect(sent).toEqual([commandOf(card, 'ApplyRequest')]);
  });

  it('[T07][F06] shows a price review with Reviewed, no change and no price editor', () => {
    const card = requestCardOf({ kind: 'priceReview', status: 'DELIVERED' });
    const { actions, sent } = recorder();
    const item = onlyCard(liveView({ cards: [card] }), actions);
    expect(headingOf(item)).toBe('Tea, 250 g');
    expect(factsOf(item)).toEqual({
      'Unit price': '₹160.00',
      Request: 'Review the price against the catalog',
      Status: 'Waiting for your decision.',
    });
    expect(namesOf(item)).toEqual([
      ['Reviewed, no change for Tea, 250 g', false],
      ['Check with shopper about Tea, 250 g', false],
      ['Decline the request for Tea, 250 g', false],
    ]);
    expect(elementsIn([item]).filter((element) => element.type === 'input')).toEqual([]);
    controlsIn([item]).forEach(click);
    expect(sent).toEqual([
      commandOf(card, 'CloseReview'),
      commandOf(card, 'Discuss'),
      commandOf(card, 'Decline'),
    ]);
  });

  it("[T07][F06] shows a discount review with the catalog's offer as Apply ₹40.00 Rice discount, and one without an offer closes with no change", () => {
    const card = requestCardOf({ kind: 'discountReview', status: 'DELIVERED' });
    const { actions, sent } = recorder();
    const item = onlyCard(liveView({ cards: [card] }), actions);
    expect(headingOf(item)).toBe('Rice, 5 kg');
    expect(factsOf(item)).toEqual({
      'Unit price': '₹400.00',
      Request: 'Check for a discount: the catalog offers ₹40.00 off',
      Status: 'Waiting for your decision.',
    });
    expect(namesOf(item)).toEqual([
      ['Apply ₹40.00 Rice discount for Rice, 5 kg', false],
      ['Reviewed, no change for Rice, 5 kg', false],
      ['Check with shopper about Rice, 5 kg', false],
      ['Decline the request for Rice, 5 kg', false],
    ]);
    controlsIn([item]).forEach(click);
    expect(sent).toEqual([
      commandOf(card, 'ApplyRequest'),
      commandOf(card, 'CloseReview'),
      commandOf(card, 'Discuss'),
      commandOf(card, 'Decline'),
    ]);

    const noOffer = requestCardOf({
      kind: 'discountReview',
      status: 'DELIVERED',
      offerDiscountPaise: null,
      itemName: 'Tea',
      size: '250 g',
    });
    const other = onlyCard(liveView({ cards: [noOffer] }));
    expect(factsOf(other).Request).toBe(
      'Check for a discount: the catalog lists no offer for this item',
    );
    expect(namesOf(other)).toEqual([
      ['Reviewed, no change for Tea, 250 g', false],
      ['Check with shopper about Tea, 250 g', false],
      ['Decline the request for Tea, 250 g', false],
    ]);
  });

  it('[T07][F06] words every status, with the reason of an expired or failed request and the origin of a verified one', () => {
    const words: Record<RequestStatus, string> = {
      QUEUED: 'New, waiting for your decision.',
      DELIVERED: 'Waiting for your decision.',
      DISCUSS: 'Checking with the shopper. The request stays open.',
      APPROVED_PENDING: 'Approved, waiting for the register to confirm the change.',
      UNCERTAIN: 'Not confirmed: the change may or may not be on the register. Check the register.',
      VERIFIED: 'Verified: the register shows the approved change.',
      REVIEWED_NO_CHANGE: 'Reviewed, no change.',
      DECLINED: 'Declined.',
      WITHDRAWN: 'Withdrawn by the shopper.',
      STALE: 'Stale: the line changed before the request was applied.',
      EXPIRED: 'Expired: not approved within 2 minutes.',
      FAILED: 'Failed: the register rejected the change.',
    };
    for (const status of REQUEST_STATUSES) {
      const card = requestCardOf({ status });
      expect(statusText(card), status).toBe(words[status]);
      expect(factsOf(onlyCard(liveView({ cards: [card] }))).Status, status).toBe(words[status]);
    }
    expect(statusText(requestCardOf({ status: 'VERIFIED', origin: 'MANUAL' }))).toBe(
      'Verified: the register already showed it after a manual edit.',
    );
    const reasons = {
      callEnded: 'Expired: the call ended.',
      laneReset: 'Expired: the lane was reset.',
      laneCancelled: 'Expired: the lane was cancelled.',
    };
    for (const [expiredReason, text] of Object.entries(reasons)) {
      const card = requestCardOf({
        status: 'EXPIRED',
        expiredReason: expiredReason as keyof typeof reasons,
      });
      expect(statusText(card), expiredReason).toBe(text);
    }
    const failures = {
      basketClosed: 'Failed: the basket was closed.',
      quantityOutOfRange: 'Failed: the quantity would be outside 0 to 99.',
      offerNotApplicable: 'Failed: the offer does not apply to this line.',
    };
    for (const [failedReason, text] of Object.entries(failures)) {
      const card = requestCardOf({
        status: 'FAILED',
        failedReason: failedReason as keyof typeof failures,
      });
      expect(statusText(card), failedReason).toBe(text);
    }
    const all = [
      ...Object.values(STATUS_WORDS),
      ...Object.values(ORIGIN_WORDS),
      ...Object.values(EXPIRED_WORDS),
      ...Object.values(FAILED_WORDS),
    ];
    expect(new Set(all).size).toBe(all.length);
    for (const text of all) expect(text).toMatch(/^[A-Z].*\.$/);
  });

  it('[T07] shows the newest request, and above it an older one still open, each once and with its controls bound to it', () => {
    const coffee = requestCardOf({ requestId: 'req-1', status: 'UNCERTAIN', generation: 2 });
    const rice = requestCardOf({ requestId: 'req-2', kind: 'discountReview', status: 'VERIFIED' });
    const bread = requestCardOf({ requestId: 'req-3', kind: 'remove', status: 'DELIVERED' });
    const view = liveView({ cards: [coffee, rice, bread] });
    expect(cardItems(view).map(headingOf)).toEqual(['Instant coffee, 200 g', 'Bread, 400 g']);
    const { actions, sent } = recorder();
    const items = cardItems(view, actions);
    for (const item of items) controlsIn([item]).forEach(click);
    expect(sent).toEqual([
      commandOf(bread, 'ApplyRequest'),
      commandOf(bread, 'Discuss'),
      commandOf(bread, 'Decline'),
    ]);
    expect(markup(RequestPanel, view).match(/<ol class="request-list">/g)).toHaveLength(1);
  });

  it("[T11][T16] turns a control on only while its command is among the card's actions and the lane is live", () => {
    const phases: SessionPhase[] = ['live', ...PHASES_NOT_LIVE];
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of REQUEST_STATUSES) {
        const card = requestCardOf({ kind, status });
        for (const phase of phases) {
          for (const control of cardControls(card, phase)) {
            const on = phase === 'live' && card.actions.includes(control.action);
            expect(control.command !== null, `${kind} ${status} ${phase} ${control.label}`).toBe(
              on,
            );
          }
        }
      }
    }
    // A control whose command the server left out of the card's actions is off.
    const card = requestCardOf({ status: 'DISCUSS', actions: ['ApplyRequest', 'Decline'] });
    const { actions, sent } = recorder();
    const item = onlyCard(liveView({ cards: [card] }), actions);
    expect(namesOf(item)).toEqual([
      ['Change to 1 for Instant coffee, 200 g', false],
      ['Check with shopper about Instant coffee, 200 g', true],
      ['Decline the request for Instant coffee, 200 g', false],
    ]);
    controlsIn([item]).forEach(click);
    expect(sent).toEqual([commandOf(card, 'ApplyRequest'), commandOf(card, 'Decline')]);
  });

  it('[T11][T16] keeps every control of an expired, stale, declined, verified or other closed card, disabled, and a click sends nothing', () => {
    for (const kind of LINE_REQUEST_KINDS) {
      const open = onlyCard(liveView({ cards: [requestCardOf({ kind, status: 'DELIVERED' })] }));
      const names = controlsIn([open]).map((control) => control.name);
      expect(names.length, kind).toBe(ACTIONS_BY_KIND[kind].length);
      const notActionable = [
        ...closedCards(kind),
        requestCardOf({ kind, status: 'APPROVED_PENDING' }),
        requestCardOf({ kind, status: 'UNCERTAIN' }),
      ];
      for (const card of notActionable) {
        const where = `${kind} ${statusText(card)}`;
        expect(card.actions, where).toEqual([]);
        const { actions, sent } = recorder();
        const item = onlyCard(liveView({ cards: [card] }), actions);
        const controls = controlsIn([item]);
        expect(
          controls.map((control) => control.name),
          where,
        ).toEqual(names);
        expect(
          controls.every((control) => control.disabled),
          where,
        ).toBe(true);
        controls.forEach(click);
        expect(sent, where).toEqual([]);
      }
    }
    for (const status of TERMINAL_REQUEST_STATUSES) {
      expect(
        cardControls(requestCardOf({ status }), 'live').every((each) => each.command === null),
      ).toBe(true);
    }
  });

  it('[T11][T16] turns every card control off unless the lane is live, and says so', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const cards = LINE_REQUEST_KINDS.map((kind) =>
        requestCardOf({ kind, status: 'DELIVERED', requestId: `request-${kind}` }),
      );
      const view = liveView({ phase, cards });
      const { actions, sent } = recorder();
      const controls = controlsIn(cardItems(view, actions));
      expect(controls.length, phase).toBe(3 + 3 + 3 + 4);
      expect(
        controls.every((control) => control.disabled),
        phase,
      ).toBe(true);
      controls.forEach(click);
      expect(sent, phase).toEqual([]);
      expect(textOf(markup(RequestPanel, view)), phase).toContain(NOT_LIVE_NOTE);
    }
    expect(textOf(markup(RequestPanel, liveView({ cards: [requestCardOf()] })))).not.toContain(
      NOT_LIVE_NOTE,
    );
  });

  it('[T07] keeps a visible unresolved marker at the top, naming the request, while it is open', () => {
    const closed = requestCardOf({ requestId: 'req-closed', status: 'DECLINED' });
    for (const status of OPEN_REQUEST_STATUSES) {
      const card = requestCardOf({ requestId: 'req-open', status });
      for (const view of [
        liveView({ cards: [closed, card] }),
        liveView({ cards: [closed, card], phase: 'reconnecting' }),
      ]) {
        expect(markerText(view), status).toBe(
          `Unresolved request: Instant coffee, 200 g. Change the quantity from 2 to 1. ${statusText(card)}Scanning can continue.`,
        );
      }
    }
    // Scanning goes on: the marker and the card stay as the basket changes.
    const open = requestCardOf({ status: 'DELIVERED' });
    const scanned = liveView({
      cards: [open],
      basket: basketOf({
        lines: SAMPLE_BASKET.lines.map((line) => (line.sku === TEA.sku ? TEA_SCANNED_AGAIN : line)),
        revision: 30,
      }),
    });
    expect(markerText(scanned)).toContain('Unresolved request: Instant coffee, 200 g.');
    expect(cardItems(scanned)).toHaveLength(1);
  });

  it('[T07] names each unresolved request, and the marker goes once no card is open', () => {
    const current = requestCardOf({
      requestId: 'req-now',
      kind: 'discountReview',
      status: 'DISCUSS',
    });
    const earlier = requestCardOf({
      requestId: 'req-before',
      status: 'UNCERTAIN',
      generation: GENERATION - 1,
    });
    const text = markerText(liveView({ cards: [earlier, current] }));
    expect(text).toContain(
      'Unresolved request: Instant coffee, 200 g. Change the quantity from 2 to 1. Not confirmed',
    );
    expect(text).toContain(
      'Unresolved request: Rice, 5 kg. Check for a discount: the catalog offers ₹40.00 off. Checking with the shopper.',
    );
    expect(openCards([earlier, current])).toEqual([earlier, current]);

    for (const status of TERMINAL_REQUEST_STATUSES) {
      const view = liveView({ cards: [requestCardOf({ status })] });
      expect(markerText(view), status).toBeNull();
    }
    expect(markerText(liveView())).toBeNull();
    expect(markerText(INITIAL_VIEW)).toBeNull();
  });

  /** The words each status keeps room for besides its own; the other open statuses keep none. */
  const OTHER_WORDS: Partial<Record<RequestStatus, string>> = {
    QUEUED: 'Checking with the shopper. The request stays open.',
    DELIVERED: 'Checking with the shopper. The request stays open.',
    DISCUSS: 'Waiting for your decision.',
  };

  it('[T16] keeps room in the marker for the words after or before Check with shopper, hidden and not as text', () => {
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of OPEN_REQUEST_STATUSES) {
        const where = `${kind} ${status}`;
        const card = requestCardOf({ kind, status });
        const marker = elementsIn(treeOf(liveView({ cards: [card] }))).find(
          (element) => element.props.className === 'request-unresolved',
        );
        if (marker === undefined) throw new Error('no marker');
        const twins = elementsIn([marker]).filter((element) => element.type === 'span');
        const other = OTHER_WORDS[status];
        expect(twins, where).toHaveLength(other === undefined ? 0 : 1);
        for (const twin of twins) {
          expect(twin.props['aria-hidden'], where).toBe('true');
          expect(twin.children, where).toEqual([]);
          expect(twin.props['data-lead'], where).toBe('Unresolved request:');
          expect(twin.props['data-rest'], where).toBe(
            ` ${cardLabel(card)}. ${requestText(card)}. ${other}`,
          );
        }
        expect(renderedText(marker), where).toBe(
          `Unresolved request: ${cardLabel(card)}. ${requestText(card)}. ${statusText(card)}Scanning can continue.`,
        );
      }
    }
  });

  it('[F09] marks the line of a change that is not confirmed, and no other, to be set narrower', () => {
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of OPEN_REQUEST_STATUSES) {
        const lines = elementsIn(treeOf(liveView({ cards: [requestCardOf({ kind, status })] })))
          .filter((element) => element.type === 'div')
          .map((element) => String(element.props.className))
          .filter((name) => name.startsWith('request-room'));
        expect(lines, `${kind} ${status}`).toEqual([
          status === 'UNCERTAIN' ? 'request-room request-unsure' : 'request-room',
        ]);
      }
    }
  });

  it('[T16] keeps room in the status of a card for the same words, and its text stays the status alone', () => {
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of REQUEST_STATUSES) {
        const where = `${kind} ${status}`;
        const card = requestCardOf({ kind, status });
        const value = elementsIn([onlyCard(liveView({ cards: [card] }))])
          .filter((element) => element.type === 'dd')
          .at(-1);
        if (value === undefined) throw new Error('no status');
        expect(otherStatusText(card), where).toBe(OTHER_WORDS[status] ?? null);
        expect(value.props['data-other'], where).toBe(OTHER_WORDS[status]);
        expect(renderedText(value), where).toBe(statusText(card));
      }
    }
  });

  it('[T16] marks a closed quantity or removal card for the room below it, and no review and no open card', () => {
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of REQUEST_STATUSES) {
        const item = onlyCard(liveView({ cards: [requestCardOf({ kind, status })] }));
        const open = (OPEN_REQUEST_STATUSES as readonly RequestStatus[]).includes(status);
        const expected = open
          ? ['request-card', 'request-card-open']
          : [
              'request-card',
              ...(status === 'VERIFIED' ? ['request-card-verified'] : []),
              ...(kind === 'setQuantity' || kind === 'remove' ? ['request-card-quantity'] : []),
            ];
        expect(String(item.props.className).split(' '), `${kind} ${status}`).toEqual(expected);
      }
    }
  });

  it('[T07] marks a card awaiting the first decision as a new request, in text', () => {
    for (const status of REQUEST_STATUSES) {
      const card = requestCardOf({ status });
      const text = renderedText(onlyCard(liveView({ cards: [card] })));
      const expected = status === 'QUEUED' || status === 'DELIVERED';
      expect(isNewRequest(card), status).toBe(expected);
      expect(text.includes('New request'), status).toBe(expected);
    }
  });

  it("[T15][T16] renders nothing but the card's own fields and fixed words: no transcript, note or free text", () => {
    for (const kind of LINE_REQUEST_KINDS) {
      for (const status of REQUEST_STATUSES) {
        const card = requestCardOf({ kind, status });
        const item = onlyCard(liveView({ cards: [card] }));
        const expected = [
          cardLabel(card),
          isNewRequest(card) ? 'New request' : '',
          'Unit price',
          kind === 'setQuantity'
            ? '₹240.00'
            : kind === 'remove'
              ? '₹100.00'
              : kind === 'priceReview'
                ? '₹160.00'
                : '₹400.00',
          'Request',
          requestText(card),
          'Status',
          statusText(card),
          ...cardControls(card, 'live').map(controlName),
        ].join('');
        expect(renderedText(item), `${kind} ${status}`).toBe(expected);
      }
    }
    const cards = REQUEST_STATUSES.map((status, index) =>
      requestCardOf({ status, requestId: `request-${index}` }),
    );
    const html = markup(RequestPanel, liveView({ cards })).toLowerCase();
    expect(html).not.toContain('transcript');
    expect(html).not.toMatch(/paid|payment/);
  });

  it('[T15][T16] shows item names and sizes that contain markup as escaped text', () => {
    const card = requestCardOf({
      kind: 'remove',
      status: 'DELIVERED',
      itemName: '<img src=x onerror=alert(1)>Bread',
      size: '<i class="injected">400 g</i>',
    });
    const view = liveView({ cards: [card] });
    const html = markup(RequestPanel, view);
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<i ');
    expect(html).not.toContain('class="injected"');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;Bread');
    expect(textOf(html)).toContain(
      'Remove <img src=x onerror=alert(1)>Bread, <i class="injected">400 g</i>, as requested',
    );
    expect(textOf(html)).toContain(
      'Unresolved request: <img src=x onerror=alert(1)>Bread, <i class="injected">400 g</i>.',
    );
  });

  it('[T16] uses native buttons and no field, with no tabindex, autofocus, inline style or heading above level three', () => {
    const views = [
      INITIAL_VIEW,
      liveView(),
      liveView({
        cards: REQUEST_STATUSES.map((status, index) =>
          requestCardOf({ status, requestId: `request-${index}` }),
        ),
      }),
      liveView({ phase: 'reconnecting', cards: [requestCardOf()] }),
    ];
    for (const view of views) {
      const html = markup(RequestPanel, view);
      expect((html.match(/<button /g) ?? []).length).toBe(
        (html.match(/<button type="button"/g) ?? []).length,
      );
      expect(html).not.toMatch(/<(?:input|label|select|textarea)[\s>]/);
      expect(html).not.toMatch(/tabindex|autofocus|<h[12][\s>]|style=|<script|role=/i);
      for (const element of elementsIn(treeOf(view))) {
        for (const handler of Object.keys(element.props).filter((prop) => /^on[A-Z]/.test(prop))) {
          const allowed = element.type === 'button' && handler === 'onClick';
          expect(allowed, `${element.type} ${handler}`).toBe(true);
        }
        expect(element.props.tabIndex).toBeUndefined();
        expect(element.props.autoFocus).toBeUndefined();
      }
    }
  });

  it('[T16][F09] offers the chime as a native checkbox, on at first, that reports each change', () => {
    expect(markup(RegisterScreen, INITIAL_VIEW)).toContain('<input type="checkbox" checked=""/>');
    expect(markup(chimePanel(false), INITIAL_VIEW)).toContain('<input type="checkbox"/>');
    const changes: boolean[] = [];
    const tree = renderPanel(
      chimePanel(true, (on) => changes.push(on)),
      liveView(),
      recorder().actions,
    );
    const controls = controlsIn(tree);
    expect(controls.map((control) => [control.kind, control.name])).toEqual([
      ['input', CHIME_LABEL],
    ]);
    const [checkbox] = controls;
    const onChange = checkbox?.element.props.onChange as
      ((event: { currentTarget: { checked: boolean } }) => void) | undefined;
    if (onChange === undefined) throw new Error('the checkbox has no change handler');
    onChange({ currentTarget: { checked: false } });
    onChange({ currentTarget: { checked: true } });
    expect(changes).toEqual([false, true]);
    // The setting says what holds without the chime, in this order and with nothing else.
    expect(textOf(markup(chimePanel(), INITIAL_VIEW))).toBe(`${CHIME_LABEL}${CHIME_NOTE}`);
    expect(CHIME_NOTE).toBe(
      'With or without the chime, each new request is shown on this page and announced.',
    );
    for (const element of elementsIn(tree)) {
      expect(element.props.tabIndex).toBeUndefined();
      expect(element.props.autoFocus).toBeUndefined();
    }
  });

  it('[F09] says when no request has arrived, and nothing else', () => {
    expect(textOf(markup(RequestPanel, INITIAL_VIEW))).toBe(NO_REQUESTS_TEXT);
  });
});
