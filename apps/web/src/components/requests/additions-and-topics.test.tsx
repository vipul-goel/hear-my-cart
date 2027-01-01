import {
  ActionIdSchema,
  LINE_TOPICS,
  OPEN_REQUEST_STATUSES,
  REQUEST_TOPICS,
  RequestCardSchema,
  TOPIC_REQUEST_STATUSES,
  isOpenRequestStatus,
  type AddItemCard,
  type CardAction,
  type LineTopicCard,
  type PlainTopicCard,
  type RequestCard,
  type RequestStatus,
  type RequestTopic,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createAnnouncements } from '../../a11y/announcements.js';
import type { RegisterView } from '../../state/view.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  asSent,
  click,
  controlsIn,
  elementsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  renderedText,
  sampleBasketIn,
  textOf,
  type Rendered,
} from '../basket/test-support.js';
import { nextStep } from '../next-step.js';
import { pairingOf } from '../pairing/test-support.js';
import { commandRefusalText } from '../refusals/refusals.js';
import { cardControls, controlName, statusText } from './cards.js';
import { createRequestPanelEffects } from './effects.js';
import { EarlierRequestsPanel, RequestPanel } from './index.js';
import {
  ADDITION_STATUSES,
  additionCardOf,
  chimeRecorder,
  fakeFrames,
  lineTopicCardOf,
  plainTopicCardOf,
  requestCardOf,
} from './test-support.js';

/*
 * The cards of a request to add an item and of a topic for the cashier (docs/FEATURES.md sections
 * 7.1 to 7.4). The words expected here are written out, not taken from the page's own templates.
 */

/** Each topic's title, as the cashier reads it. */
const TITLES: Readonly<Record<RequestTopic, string>> = {
  itemQuestion: 'A question about an item',
  itemReplacement: 'A different one of an item',
  itemNotInStore: "An item that is not in the store's list",
  bag: 'A bag',
  packingHelp: 'Help with packing or carrying',
  payment: 'A question about paying',
  receipt: 'A question about the receipt',
  wait: 'Please wait a moment',
  talk: 'The shopper would like to talk to you',
};

type TopicStatus = (typeof TOPIC_REQUEST_STATUSES)[number];
type TopicCard = LineTopicCard | PlainTopicCard;

/** A topic in each form it can have, with the words that are its own. */
interface TopicCase {
  readonly name: string;
  readonly card: (fields?: Parameters<typeof plainTopicCardOf>[1]) => TopicCard;
  readonly title: string;
  /** The item and size of a topic about a line; null for a topic alone. */
  readonly item: string | null;
  /** The request in one line. */
  readonly summary: string;
  /** The request inside a sentence. */
  readonly inSentence: string;
}

const TOPIC_CASES: readonly TopicCase[] = [
  ...REQUEST_TOPICS.map((topic) => ({
    name: `${topic} alone`,
    card: (fields: Parameters<typeof plainTopicCardOf>[1] = {}) => plainTopicCardOf(topic, fields),
    title: TITLES[topic],
    item: null,
    summary: TITLES[topic],
    inSentence: `request “${TITLES[topic]}”`,
  })),
  ...LINE_TOPICS.map((topic) => ({
    name: `${topic} about a line`,
    card: (fields: Parameters<typeof plainTopicCardOf>[1] = {}) => lineTopicCardOf(topic, fields),
    title: TITLES[topic],
    item: 'Tea, 250 g',
    summary: `${TITLES[topic]}. Tea, 250 g`,
    inSentence: `request “${TITLES[topic]}” for Tea, 250 g`,
  })),
];

const TOPIC_STATUS_WORDS: Readonly<Record<TopicStatus, string>> = {
  QUEUED: 'New, waiting for your decision.',
  DELIVERED: 'Waiting for your decision.',
  DISCUSS: 'Checking with the shopper. The request stays open.',
  REVIEWED_NO_CHANGE: 'Done.',
  DECLINED: 'Declined.',
  WITHDRAWN: 'Withdrawn by the shopper.',
  EXPIRED: 'Expired: not answered within 2 minutes.',
};

const ADDITION_STATUS_WORDS: Readonly<Partial<Record<RequestStatus, string>>> = {
  QUEUED: 'New, waiting for your decision.',
  DELIVERED: 'Waiting for your decision.',
  DISCUSS: 'Checking with the shopper. The request stays open.',
  APPROVED_PENDING: 'Approved, waiting for the register to confirm the change.',
  UNCERTAIN: 'Not confirmed: the change may or may not be on the register. Check the register.',
  VERIFIED: 'Verified: the register shows the approved change.',
  DECLINED: 'Declined.',
  WITHDRAWN: 'Withdrawn by the shopper.',
  STALE: 'Stale: the bill does not show the quantity that was asked for.',
  EXPIRED: 'Expired: not approved within 2 minutes.',
  FAILED: 'Failed: the register rejected the change.',
};

/** The status words kept room for beside those shown, while Check with shopper can change them. */
const OTHER_WORDS: Readonly<Partial<Record<RequestStatus, string>>> = {
  QUEUED: 'Checking with the shopper. The request stays open.',
  DELIVERED: 'Checking with the shopper. The request stays open.',
  DISCUSS: 'Waiting for your decision.',
};

const EXPIRED_WORDS = {
  timeout: 'Expired: not approved within 2 minutes.',
  callEnded: 'Expired: the call ended.',
  laneReset: 'Expired: the lane was reset.',
  laneCancelled: 'Expired: the lane was cancelled.',
} as const;

/** A topic is never approved, so its timeout has words of its own. */
const TOPIC_EXPIRED_WORDS = {
  timeout: 'Expired: not answered within 2 minutes.',
  callEnded: 'Expired: the call ended.',
  laneReset: 'Expired: the lane was reset.',
  laneCancelled: 'Expired: the lane was cancelled.',
} as const;

const FAILED_WORDS = {
  basketClosed: 'Failed: the basket was closed.',
  quantityOutOfRange: 'Failed: the quantity would be outside 0 to 99.',
  offerNotApplicable: 'Failed: the offer does not apply to this line.',
  registerRejected: 'Failed: the register rejected the change.',
} as const;

const keysOf = <K extends string>(record: Readonly<Partial<Record<K, unknown>>>) =>
  Object.keys(record) as K[];

const treeOf = (view: RegisterView, actions = recorder().actions) =>
  elementsIn(renderPanel(RequestPanel, view, actions));

/** The list item of the only card shown. */
function onlyCard(card: RequestCard, actions = recorder().actions): Rendered {
  const items = treeOf(liveView({ cards: [card] }), actions).filter(({ type }) => type === 'li');
  const [item] = items;
  if (item === undefined || items.length !== 1) throw new Error('not exactly one card');
  return item;
}

const headingOf = (item: Rendered) =>
  elementsIn([item])
    .filter(({ type }) => type === 'h3')
    .map(renderedText);

/** Each term with its description, in order. */
function factsOf(item: Rendered): string[][] {
  const texts = elementsIn([item]).filter(({ type }) => type === 'dt' || type === 'dd');
  const facts: string[][] = [];
  for (const element of texts) {
    if (element.type === 'dt') facts.push([renderedText(element)]);
    else facts.at(-1)?.push(renderedText(element));
  }
  return facts;
}

/** The large numbers of the card, from and to, or null when it shows none. */
function numbersOf(item: Rendered): unknown[] | null {
  const change = elementsIn([item]).find(({ props }) => props.className === 'request-change');
  if (change === undefined) return null;
  expect(change.props['aria-hidden']).toBe('true');
  return [change.props['data-from'], change.props['data-to']];
}

/** What a sighted cashier reads on each button: its text without the part for screen readers. */
const labelsOf = (item: Rendered) =>
  elementsIn([item])
    .filter(({ type }) => type === 'button')
    .map(({ children }) => children.filter((child) => typeof child === 'string').join(''));

const namesOf = (item: Rendered) => controlsIn([item]).map(({ name }) => name);

const commandOf = (card: RequestCard, type: CardAction) => ({
  type,
  generation: card.generation,
  requestId: card.requestId,
  requestVersion: card.requestVersion,
});

const topicNames = (inSentence: string) => [
  `Done with the ${inSentence}`,
  `Check with shopper about the ${inSentence}`,
  `Decline the ${inSentence}`,
];

describe('the card of a request to add an item', () => {
  it.each([1, 12])(
    '[F07][F09] asks to add %i: item and size, price, the request, 0 and the number, and its three buttons',
    (quantity) => {
      const card = additionCardOf({
        status: 'DELIVERED',
        requestVersion: 4,
        requestedQuantity: quantity,
      });
      const { actions, sent } = recorder();
      const item = onlyCard(card, actions);
      expect(headingOf(item)).toEqual(['Filter coffee, 200 g']);
      expect(factsOf(item)).toEqual([
        ['Unit price', '₹260.00'],
        ['Request', `Add ${quantity} to the bill`],
        ['Status', 'Waiting for your decision.'],
      ]);
      expect(numbersOf(item)).toEqual([0, quantity]);
      expect(labelsOf(item)).toEqual([`Add ${quantity}`, 'Check with shopper', 'Decline']);
      expect(namesOf(item)).toEqual([
        `Add ${quantity} of Filter coffee, 200 g`,
        'Check with shopper about Filter coffee, 200 g',
        'Decline the request for Filter coffee, 200 g',
      ]);
      controlsIn([item]).forEach(click);
      expect(sent).toEqual([
        commandOf(card, 'ApplyRequest'),
        commandOf(card, 'Discuss'),
        commandOf(card, 'Decline'),
      ]);
      for (const command of sent) expect(() => asSent(command)).not.toThrow();
    },
  );

  it('[F08][F09] words every status an addition can have, with each origin and reason', () => {
    expect(keysOf(ADDITION_STATUS_WORDS).sort()).toEqual([...ADDITION_STATUSES].sort());
    for (const status of ADDITION_STATUSES) {
      const card = additionCardOf({ status });
      expect(statusText(card), status).toBe(ADDITION_STATUS_WORDS[status]);
      expect(factsOf(onlyCard(card)).at(-1), status).toEqual([
        'Status',
        ADDITION_STATUS_WORDS[status],
      ]);
    }
    expect(statusText(additionCardOf({ status: 'VERIFIED', origin: 'MANUAL' }))).toBe(
      'Verified: the register already showed it after a manual edit.',
    );
    for (const expiredReason of keysOf(EXPIRED_WORDS)) {
      const card = additionCardOf({ status: 'EXPIRED', expiredReason });
      expect(statusText(card)).toBe(EXPIRED_WORDS[expiredReason]);
    }
    for (const failedReason of keysOf(FAILED_WORDS)) {
      const card = additionCardOf({ status: 'FAILED', failedReason });
      expect(statusText(card)).toBe(FAILED_WORDS[failedReason]);
    }
  });

  it('[F09] shows the numbers while it is open, and keeps the room of a quantity card once it has closed', () => {
    for (const status of ADDITION_STATUSES) {
      const item = onlyCard(additionCardOf({ status, requestedQuantity: 3 }));
      const quantity = onlyCard(requestCardOf({ status }));
      expect(item.props.className, status).toBe(quantity.props.className);
      expect(numbersOf(item), status).toEqual(isOpenRequestStatus(status) ? [0, 3] : null);
    }
  });
});

describe('the card of a topic for the cashier', () => {
  it.each(TOPIC_CASES)(
    '[F07][F09] $name: the topic as its title, the item only if it is about one, no price and no number, and its three buttons',
    ({ card: cardWith, title, item: about, inSentence }) => {
      const card = cardWith({ status: 'DELIVERED', requestVersion: 4 });
      const { actions, sent } = recorder();
      const item = onlyCard(card, actions);
      expect(headingOf(item)).toEqual([title]);
      expect(factsOf(item)).toEqual([
        ...(about === null ? [] : [['Item', about]]),
        ['Status', 'Waiting for your decision.'],
      ]);
      expect(numbersOf(item)).toBeNull();
      expect(labelsOf(item)).toEqual(['Done', 'Check with shopper', 'Decline']);
      expect(namesOf(item)).toEqual(topicNames(inSentence));
      controlsIn([item]).forEach(click);
      expect(sent).toEqual([
        commandOf(card, 'CloseReview'),
        commandOf(card, 'Discuss'),
        commandOf(card, 'Decline'),
      ]);
      for (const command of sent) expect(() => asSent(command)).not.toThrow();
    },
  );

  it.each(TOPIC_CASES)('[F08][F09] $name: words every status it can have', ({ card: cardWith }) => {
    for (const status of TOPIC_REQUEST_STATUSES) {
      const card = cardWith({ status });
      expect(statusText(card), status).toBe(TOPIC_STATUS_WORDS[status]);
      expect(factsOf(onlyCard(card)).at(-1), status).toEqual([
        'Status',
        TOPIC_STATUS_WORDS[status],
      ]);
    }
    for (const expiredReason of keysOf(TOPIC_EXPIRED_WORDS)) {
      const card = cardWith({ status: 'EXPIRED', expiredReason });
      expect(statusText(card)).toBe(TOPIC_EXPIRED_WORDS[expiredReason]);
    }
  });

  it('[F08] only a topic is "Done.": a review closed the same way keeps its words', () => {
    for (const kind of ['priceReview', 'discountReview'] as const) {
      const card = requestCardOf({ kind, status: 'REVIEWED_NO_CHANGE' });
      expect(statusText(card), kind).toBe('Reviewed, no change.');
    }
  });

  it.each(TOPIC_CASES)(
    '[F09] $name: has the room of a review card, open and closed',
    ({ card: cardWith }) => {
      for (const status of TOPIC_REQUEST_STATUSES) {
        const item = onlyCard(cardWith({ status }));
        const review = onlyCard(requestCardOf({ kind: 'priceReview', status }));
        expect(item.props.className, status).toBe(review.props.className);
      }
    },
  );

  it.each(TOPIC_CASES)(
    '[F08][F09] $name: no word says that the bill changed, that somebody came, or that anything was given, exchanged or paid',
    ({ card: cardWith }) => {
      for (const status of TOPIC_REQUEST_STATUSES) {
        const text = renderedText(onlyCard(cardWith({ status })));
        expect(text, status).not.toMatch(
          /\b(?:bill|basket|changed?|added|removed|came|given|exchanged|replaced|paid|payment|verified)\b|₹/i,
        );
      }
    },
  );
});

/** Every card of the two kinds, in every status it can have, with its words in one line. */
const ALL_CARDS: readonly { readonly card: RequestCard; readonly summary: string }[] = [
  ...[1, 12].flatMap((requestedQuantity) =>
    ADDITION_STATUSES.map((status) => ({
      card: additionCardOf({ status, requestedQuantity }),
      summary: `Filter coffee, 200 g. Add ${requestedQuantity} to the bill`,
    })),
  ),
  ...TOPIC_CASES.flatMap(({ card, summary }) =>
    TOPIC_REQUEST_STATUSES.map((status) => ({ card: card({ status }), summary })),
  ),
];

const where = ({ card, summary }: (typeof ALL_CARDS)[number]) => `${summary}, ${card.status}`;

describe('the cards of both kinds on the page', () => {
  it('[F07][F09] a control is on only while the lane is live and its command is among the actions of the card', () => {
    for (const each of ALL_CARDS) {
      const { card } = each;
      const actionable = ['QUEUED', 'DELIVERED', 'DISCUSS'].includes(card.status);
      const live = cardControls(card, 'live');
      expect(live, where(each)).toHaveLength(3);
      for (const control of live) {
        expect(control.command, where(each)).toEqual(
          actionable ? commandOf(card, control.action) : null,
        );
      }
      for (const phase of PHASES_NOT_LIVE) {
        const controls = cardControls(card, phase);
        expect(controls.map(controlName)).toEqual(live.map(controlName));
        expect(
          controls.every(({ command }) => command === null),
          `${where(each)}, ${phase}`,
        ).toBe(true);
      }
    }
  });

  it('[F07][F09] a control that the card does not list is shown off, and a press on it sends nothing', () => {
    const cards: readonly RequestCard[] = [
      additionCardOf({ status: 'DISCUSS', actions: ['Decline'] }),
      plainTopicCardOf('bag', { status: 'DISCUSS', actions: ['Decline'] }),
      lineTopicCardOf('itemQuestion', { status: 'DISCUSS', actions: ['Decline'] }),
    ];
    for (const card of cards) {
      const { actions, sent } = recorder();
      const controls = controlsIn([onlyCard(card, actions)]);
      expect(controls.map(({ disabled }) => disabled)).toEqual([true, true, false]);
      controls.forEach(click);
      expect(sent).toEqual([commandOf(card, 'Decline')]);
    }
  });

  it('[F09] the unresolved marker names the request while it is open, with room for the words of Check with shopper', () => {
    for (const each of ALL_CARDS) {
      const { card, summary } = each;
      const marker = treeOf(liveView({ cards: [card] })).find(
        ({ props }) => props.className === 'request-unresolved',
      );
      if (!isOpenRequestStatus(card.status)) {
        expect(marker, where(each)).toBeUndefined();
        continue;
      }
      if (marker === undefined) throw new Error('no marker');
      expect(renderedText(marker), where(each)).toBe(
        `Unresolved request: ${summary}. ${ADDITION_STATUS_WORDS[card.status]}Scanning can continue.`,
      );
      const other = OTHER_WORDS[card.status];
      const twins = elementsIn([marker]).filter(({ type }) => type === 'span');
      expect(
        twins.map(({ props }) => props['data-rest']),
        where(each),
      ).toEqual(other === undefined ? [] : [` ${summary}. ${other}`]);
    }
  });

  it('[F09] the live region says a card that arrives, each change of its status, and nothing twice', () => {
    const cases = [
      { cardWith: additionCardOf, summary: 'Filter coffee, 200 g. Add 1 to the bill' },
      ...TOPIC_CASES.map(({ card, summary }) => ({ cardWith: card, summary })),
    ];
    for (const { cardWith, summary } of cases) {
      const announcements = createAnnouncements();
      const say = (card: RequestCard) => announcements.next(liveView({ cards: [card] }));
      expect(say(cardWith())).toBe(
        `New request: ${summary}. Status: New, waiting for your decision.`,
      );
      expect(say(cardWith())).toBeNull();
      expect(say(cardWith({ status: 'DISCUSS', requestVersion: 2 }))).toBe(
        `Request updated: ${summary}. Status: Checking with the shopper. The request stays open.`,
      );
      expect(say(cardWith({ status: 'DECLINED', requestVersion: 3 }))).toBe(
        `Request updated: ${summary}. Status: Declined. Its controls are now disabled.`,
      );
    }
    const done = createAnnouncements();
    done.next(liveView({ cards: [plainTopicCardOf('wait')] }));
    const closed = plainTopicCardOf('wait', { status: 'REVIEWED_NO_CHANGE', requestVersion: 2 });
    expect(done.next(liveView({ cards: [closed] }))).toBe(
      'Request updated: Please wait a moment. Status: Done. Its controls are now disabled.',
    );
  });

  it('[F09] of a request that closed while the register was disconnected it says so, and sends the cashier to the basket for an addition only', () => {
    const END = 'closed while the register was disconnected. This page was not told how.';
    const cases: readonly (readonly [RequestCard, string])[] = [
      [additionCardOf(), `The request for Filter coffee, 200 g ${END} Check the basket.`],
      ...TOPIC_CASES.map(({ card, inSentence }) => [card(), `The ${inSentence} ${END}`] as const),
    ];
    for (const [card, text] of cases) {
      const view = liveView({ closedWhileDisconnected: [card] });
      const shown = treeOf(view).filter(({ props }) => props.className === 'request-closed');
      expect(shown.map(renderedText)).toEqual([text]);
      expect(createAnnouncements().next(view)).toBe(text);
    }
  });

  it('[F09] an earlier request is one entry: its title in bold, what was asked, and how it ended', () => {
    for (const each of ALL_CARDS) {
      const { card, summary } = each;
      if (isOpenRequestStatus(card.status)) continue;
      const view = liveView({ cards: [card, requestCardOf({ requestId: 'request-new' })] });
      const elements = elementsIn(renderPanel(EarlierRequestsPanel, view, recorder().actions));
      const textsOf = (type: string) =>
        elements.filter((element) => element.type === type).map(renderedText);
      expect(textsOf('li'), where(each)).toEqual([`${summary}. ${statusText(card)}`]);
      const title = card.kind === 'topic' ? TITLES[card.topic] : 'Filter coffee, 200 g';
      expect(textsOf('strong'), where(each)).toEqual([`${title}.`]);
    }
  });

  it('[F09] the first button of an open card is the next step, and none is while a change settles', () => {
    for (const each of ALL_CARDS) {
      const { card } = each;
      const step = nextStep(liveView({ pairing: pairingOf('linked'), cards: [card] }));
      if (!isOpenRequestStatus(card.status)) {
        expect(step, where(each)).toEqual({ control: 'ready' });
      } else if (card.actions.length === 0) {
        expect(step, where(each)).toBeNull();
      } else {
        const action = card.kind === 'topic' ? 'CloseReview' : 'ApplyRequest';
        expect(step, where(each)).toEqual({
          control: 'card',
          requestId: card.requestId,
          action,
        });
        const solid = elementsIn([onlyCard(card)]).filter(({ props }) =>
          String(props.className).includes('register-button-next'),
        );
        expect(solid, where(each)).toHaveLength(1);
      }
      const closed = liveView({ basket: sampleBasketIn('CLOSED'), cards: [card] });
      expect(nextStep(closed), where(each)).toBeNull();
    }
  });

  it('[F09] a painted QUEUED card gets its receipt, and a new one the chime, once', () => {
    for (const card of [
      additionCardOf(),
      plainTopicCardOf('bag'),
      lineTopicCardOf('itemReplacement'),
    ]) {
      const frames = fakeFrames();
      const chime = chimeRecorder();
      const { actions, sent } = recorder();
      const effects = createRequestPanelEffects(frames, chime.player);
      effects.show([card], true, actions);
      effects.show([card], true, actions);
      frames.frame();
      frames.frame();
      expect(sent).toEqual([
        {
          type: 'CardRendered',
          generation: card.generation,
          requestId: card.requestId,
          requestVersion: card.requestVersion,
        },
      ]);
      expect(chime.plays()).toBe(1);
    }
  });

  it('[F09] a refused press is named as its button is, and a stale one says what can have changed', () => {
    const refusalOf = (
      card: RequestCard,
      type: CardAction,
      reason: 'staleVersion' | 'notAllowed',
    ) =>
      commandRefusalText(
        [],
        {
          actionId: ActionIdSchema.parse('action-refused'),
          command: commandOf(card, type),
          reason,
          order: 1,
          line: null,
          card,
        },
        null,
      );
    expect(
      refusalOf(additionCardOf({ requestedQuantity: 2 }), 'ApplyRequest', 'staleVersion'),
    ).toBe(
      'Add 2 of Filter coffee, 200 g was refused: the request or the bill changed before the register received it.',
    );
    for (const { card, inSentence } of TOPIC_CASES) {
      expect(refusalOf(card(), 'CloseReview', 'staleVersion')).toBe(
        `Done with the ${inSentence} was refused: the request changed before the register received it.`,
      );
      expect(refusalOf(card(), 'Decline', 'notAllowed')).toBe(
        `Decline the ${inSentence} was refused: the register does not allow it now.`,
      );
    }
  });
});

describe('where the words of a card come from', () => {
  const NAME = 'Zq<b>7</b> & "Ö"';
  const SIZE = '<i>9</i> zz';
  const ITEM = `${NAME}, ${SIZE}`;
  const IDS = { requestId: 'id-request-zz', generation: GENERATION, requestVersion: 77 };
  const OPEN = { status: 'DELIVERED', origin: null, expiredReason: null, failedReason: null };
  const LINE = { lineId: 'id-line-zz', itemName: NAME, size: SIZE };
  const CHANGE = ['ApplyRequest', 'Discuss', 'Decline'];
  const REVIEW = ['CloseReview', 'Discuss', 'Decline'];
  const PRICED = { ...IDS, ...OPEN, itemName: NAME, size: SIZE, unitPricePaise: 123_457 };
  const ON_LINE = { ...PRICED, ...LINE, existingQuantity: 41, expectedLineVersion: 88 };

  interface Member {
    readonly card: unknown;
    /** The unresolved marker's words, the title, the facts and the names of the buttons. */
    readonly summary: string;
    readonly title: string;
    readonly facts: string;
    readonly names: readonly string[];
  }

  const itemNames = (first: readonly string[]) => [
    ...first,
    `Check with shopper about ${ITEM}`,
    `Decline the request for ${ITEM}`,
  ];

  const priced = (request: string) => ({
    summary: `${ITEM}. ${request}`,
    title: ITEM,
    facts: `Unit price₹1,234.57Request${request}`,
  });

  const MEMBERS: readonly Member[] = [
    {
      card: {
        ...ON_LINE,
        kind: 'setQuantity',
        requestedQuantity: 53,
        offerDiscountPaise: null,
        actions: CHANGE,
      },
      ...priced('Change the quantity from 41 to 53'),
      names: itemNames([`Change to 53 for ${ITEM}`]),
    },
    {
      card: {
        ...ON_LINE,
        kind: 'remove',
        requestedQuantity: 0,
        offerDiscountPaise: null,
        actions: CHANGE,
      },
      ...priced('Remove the item: quantity from 41 to 0'),
      names: itemNames([`Remove ${ITEM}, as requested`]),
    },
    {
      card: {
        ...ON_LINE,
        kind: 'priceReview',
        requestedQuantity: null,
        offerDiscountPaise: null,
        actions: REVIEW,
      },
      ...priced('Review the price against the catalog'),
      names: itemNames([`Reviewed, no change for ${ITEM}`]),
    },
    {
      card: {
        ...ON_LINE,
        kind: 'discountReview',
        requestedQuantity: null,
        offerDiscountPaise: 919,
        actions: ['ApplyRequest', ...REVIEW],
      },
      ...priced('Check for a discount: the catalog offers ₹9.19 off'),
      names: itemNames([
        `Apply ₹9.19 ${NAME} discount for ${ITEM}`,
        `Reviewed, no change for ${ITEM}`,
      ]),
    },
    {
      card: { ...PRICED, kind: 'addItem', requestedQuantity: 53, actions: CHANGE },
      ...priced('Add 53 to the bill'),
      names: itemNames([`Add 53 of ${ITEM}`]),
    },
    ...LINE_TOPICS.map((topic) => ({
      card: { ...IDS, ...OPEN, ...LINE, kind: 'topic', topic, actions: REVIEW },
      summary: `${TITLES[topic]}. ${ITEM}`,
      title: TITLES[topic],
      facts: `Item${ITEM}`,
      names: topicNames(`request “${TITLES[topic]}” for ${ITEM}`),
    })),
    ...REQUEST_TOPICS.map((topic) => ({
      card: { ...IDS, ...OPEN, kind: 'topic', topic, actions: REVIEW },
      summary: TITLES[topic],
      title: TITLES[topic],
      facts: '',
      names: topicNames(`request “${TITLES[topic]}”`),
    })),
  ];

  it("[F08][F09] the panel holds the card's own fields in the fixed templates and nothing else, for every member of a card", () => {
    for (const { card: fields, summary, title, facts, names } of MEMBERS) {
      const card = RequestCardSchema.parse(fields);
      const html = markup(RequestPanel, liveView({ cards: [card] }));
      expect(textOf(html)).toBe(
        [
          `Unresolved request: ${summary}. Waiting for your decision.`,
          'Scanning can continue.',
          title,
          'New request',
          facts,
          'StatusWaiting for your decision.',
          ...names,
        ].join(''),
      );
      // The item's own text is escaped, and what binds the card is not shown.
      expect(html).not.toMatch(/<[bi]>/);
      expect(html).not.toMatch(/id-request-zz|id-line-zz|\b77\b|\b88\b|transcript/);
    }
  });

  it('[F08] a card with a field for anything else, such as the words of a caller, is no card', () => {
    const extra: readonly object[] = [
      additionCardOf() satisfies AddItemCard,
      lineTopicCardOf('itemQuestion'),
      plainTopicCardOf('talk'),
    ];
    for (const card of extra) {
      expect(RequestCardSchema.safeParse(card).success).toBe(true);
      for (const field of ['note', 'words', 'transcript']) {
        expect(RequestCardSchema.safeParse({ ...card, [field]: 'hello' }).success).toBe(false);
      }
    }
  });

  it('[F09] every open status is among those checked above', () => {
    const open = new Set(
      ALL_CARDS.map(({ card }) => card.status).filter((status) => isOpenRequestStatus(status)),
    );
    expect([...open].sort()).toEqual([...OPEN_REQUEST_STATUSES].sort());
  });
});
