import {
  isAddition,
  isLineTopic,
  isOpenRequestStatus,
  isTopic,
  type AddItemCard,
  type CardAction,
  type ExpiredReason,
  type FailedReason,
  type LineRequestCard,
  type RequestCard,
  type RequestStatus,
  type RequestTopic,
  type VerifiedOrigin,
} from '@hear-my-cart/contracts';

import type { CommandDraft, SessionPhase } from '../../state/view.js';
import { formatRupees } from '../total/money.js';

/*
 * A request card as the register shows it (docs/FEATURES.md sections 7.1 to 7.4): the item and
 * size, the unit price, what the shopper asked, the status in words and the controls of the card
 * table. The card of a topic shows the topic in place of the item, then the item if it is about
 * one, and no price: a topic asks for the cashier's attention and changes nothing on the bill.
 * Everything shown comes from the card's own fields through these fixed templates; a card has no
 * field for a caller's words, and none is ever shown.
 */

/** A command a card control sends. */
export type CardActionDraft = Extract<CommandDraft, { type: CardAction }>;

/** The receipt the register sends once it has painted a QUEUED card. */
export type CardRenderedDraft = Extract<CommandDraft, { type: 'CardRendered' }>;

/** The item and size of a card that names an item, for example "Instant coffee, 200 g". */
export function cardLabel(card: Pick<LineRequestCard, 'itemName' | 'size'>): string {
  return `${card.itemName}, ${card.size}`;
}

/** Each topic as its card's title. */
export const TOPIC_TITLES: Readonly<Record<RequestTopic, string>> = {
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

/** The card's title: the topic of a topic card, the item and size of every other card. */
export function cardTitle(card: RequestCard): string {
  return isTopic(card) ? TOPIC_TITLES[card.topic] : cardLabel(card);
}

/**
 * What the shopper asked, in words: from the quantity the request was made against to the one
 * asked for, a removal, a price review, a discount review with the catalog's offer if there is one,
 * or how many of an item to add. A topic has no such words: its title says it.
 */
export function requestText(card: LineRequestCard | AddItemCard): string {
  switch (card.kind) {
    case 'setQuantity':
      return card.requestedQuantity === null
        ? `Change the quantity from ${card.existingQuantity}`
        : `Change the quantity from ${card.existingQuantity} to ${card.requestedQuantity}`;
    case 'remove':
      return `Remove the item: quantity from ${card.existingQuantity} to 0`;
    case 'priceReview':
      return 'Review the price against the catalog';
    case 'discountReview':
      return card.offerDiscountPaise === null
        ? 'Check for a discount: the catalog lists no offer for this item'
        : `Check for a discount: the catalog offers ${formatRupees(card.offerDiscountPaise)} off`;
    case 'addItem':
      return `Add ${card.requestedQuantity} to the bill`;
  }
}

/**
 * What stands after the title where a request is said in one line: the words of the request, the
 * item of a topic about one, or null for a topic alone.
 */
export function requestDetail(card: RequestCard): string | null {
  if (!isTopic(card)) return requestText(card);
  return isLineTopic(card) ? cardLabel(card) : null;
}

/** The request in one line, for example "Bread, 400 g. Remove the item: quantity from 1 to 0". */
export function requestSummary(card: RequestCard): string {
  const detail = requestDetail(card);
  return detail === null ? cardTitle(card) : `${cardTitle(card)}. ${detail}`;
}

/**
 * The request as part of a sentence: "request for Bread, 400 g". A topic stands in quotation marks,
 * so that its own words are not read as part of the sentence: "request “A bag”".
 */
function requestName(card: RequestCard): string {
  if (!isTopic(card)) return `request for ${cardLabel(card)}`;
  const topic = `request “${cardTitle(card)}”`;
  return isLineTopic(card) ? `${topic} for ${cardLabel(card)}` : topic;
}

/** Each status in words. VERIFIED, EXPIRED and FAILED are followed by their origin or reason. */
export const STATUS_WORDS: Readonly<Record<RequestStatus, string>> = {
  QUEUED: 'New, waiting for your decision.',
  DELIVERED: 'Waiting for your decision.',
  DISCUSS: 'Checking with the shopper. The request stays open.',
  APPROVED_PENDING: 'Approved, waiting for the register to confirm the change.',
  UNCERTAIN: 'Not confirmed: the change may or may not be on the register. Check the register.',
  VERIFIED: 'Verified.',
  REVIEWED_NO_CHANGE: 'Reviewed, no change.',
  DECLINED: 'Declined.',
  WITHDRAWN: 'Withdrawn by the shopper.',
  STALE: 'Stale: the line changed before the request was applied.',
  EXPIRED: 'Expired.',
  FAILED: 'Failed.',
};

/** REVIEWED_NO_CHANGE of a topic: the cashier marked it as done. */
export const TOPIC_DONE_WORDS = 'Done.';

/**
 * STALE of an addition, which has no line of its own on the bill: the bill shows another quantity of
 * the item, or the item was taken off again.
 */
export const ADDITION_STALE_WORDS =
  'Stale: the bill does not show the quantity that was asked for.';

/** EXPIRED of a topic by timeout: a topic is never approved, so it was not answered in time. */
export const TOPIC_TIMEOUT_WORDS = 'Expired: not answered within 2 minutes.';

/** How a VERIFIED result came about, in words. */
export const ORIGIN_WORDS: Readonly<Record<VerifiedOrigin, string>> = {
  COMMAND: 'Verified: the register shows the approved change.',
  MANUAL: 'Verified: the register already showed it after a manual edit.',
};

/** Why a request expired, in words. */
export const EXPIRED_WORDS: Readonly<Record<ExpiredReason, string>> = {
  timeout: 'Expired: not approved within 2 minutes.',
  callEnded: 'Expired: the call ended.',
  laneReset: 'Expired: the lane was reset.',
  laneCancelled: 'Expired: the lane was cancelled.',
};

/** Why an approved change failed, in words. */
export const FAILED_WORDS: Readonly<Record<FailedReason, string>> = {
  basketClosed: 'Failed: the basket was closed.',
  quantityOutOfRange: 'Failed: the quantity would be outside 0 to 99.',
  offerNotApplicable: 'Failed: the offer does not apply to this line.',
  registerRejected: 'Failed: the register rejected the change.',
};

/** The card's status in words, with the VERIFIED origin, the EXPIRED reason or the FAILED reason. */
export function statusText(card: RequestCard): string {
  if (card.status === 'VERIFIED' && card.origin !== null) return ORIGIN_WORDS[card.origin];
  if (card.status === 'EXPIRED' && card.expiredReason !== null) {
    if (card.expiredReason === 'timeout' && isTopic(card)) return TOPIC_TIMEOUT_WORDS;
    return EXPIRED_WORDS[card.expiredReason];
  }
  if (card.status === 'FAILED' && card.failedReason !== null) {
    return FAILED_WORDS[card.failedReason];
  }
  if (card.status === 'REVIEWED_NO_CHANGE' && isTopic(card)) return TOPIC_DONE_WORDS;
  if (card.status === 'STALE' && isAddition(card)) return ADDITION_STALE_WORDS;
  return STATUS_WORDS[card.status];
}

/**
 * The status words on the other side of a press on Check with shopper: those of DISCUSS while the
 * card is new, those of DELIVERED once it is being checked. The page keeps room for the longer of
 * the two, so that the press moves nothing below. Null in every other status.
 */
export function otherStatusText(card: RequestCard): string | null {
  if (isNewRequest(card)) return STATUS_WORDS.DISCUSS;
  return card.status === 'DISCUSS' ? STATUS_WORDS.DELIVERED : null;
}

/** What the unresolved marker says of a request with these status words: item, request, status. */
export function unresolvedText(card: RequestCard, status: string): string {
  return `${requestSummary(card)}. ${status}`;
}

/**
 * Shown and announced for a request that closed while the register was disconnected. The page does
 * not know how it closed, so it says no more than that. It sends the cashier to the basket only for
 * a request that can have changed it, which a topic never does.
 */
export function closedWhileDisconnectedText(card: RequestCard): string {
  const text = `The ${requestName(card)} closed while the register was disconnected. This page was not told how.`;
  return isTopic(card) ? text : `${text} Check the basket.`;
}

/** Whether the request is unresolved: QUEUED, DELIVERED, DISCUSS, APPROVED_PENDING or UNCERTAIN. */
export function isOpen(card: RequestCard): boolean {
  return isOpenRequestStatus(card.status);
}

/** The cards still unresolved, in the order the panel shows them. */
export function openCards(cards: readonly RequestCard[]): readonly RequestCard[] {
  return cards.filter(isOpen);
}

/** The cards as the screen divides them between its Requests and its Earlier requests sections. */
export interface DividedCards {
  /** The request the cashier deals with, and any other that is still open, in order of arrival. */
  readonly current: readonly RequestCard[];
  /** Every other request, the newest first. All of them are closed. */
  readonly earlier: readonly RequestCard[];
}

/**
 * Divides the cards, given in order of arrival. The newest is current, open or closed, so a request
 * that closes stays in its place until the next one arrives. An open one is never among the earlier.
 */
export function divideCards(cards: readonly RequestCard[]): DividedCards {
  const newest = cards.at(-1);
  const isCurrent = (card: RequestCard) => card === newest || isOpen(card);
  return {
    current: cards.filter(isCurrent),
    earlier: cards.filter((card) => !isCurrent(card)).reverse(),
  };
}

/**
 * Whether the card is new to the cashier: it arrived and no decision was taken on it yet (QUEUED
 * or DELIVERED). Such a card carries a "New request" marker in text.
 */
export function isNewRequest(card: RequestCard): boolean {
  return card.status === 'QUEUED' || card.status === 'DELIVERED';
}

/** A card control: its label from the card table, what it acts on, and what it sends. */
export interface CardControl {
  readonly action: CardAction;
  /** The visible label, from the card table. */
  readonly label: string;
  /**
   * Read after the label by a screen reader only, so that the name says which item it acts on, or
   * which topic.
   */
  readonly itemText: string;
  /** What it sends; null while it is off. */
  readonly command: CardActionDraft | null;
}

/** What a card control sends: the card's generation, request ID and the request version shown. */
export function cardCommand(card: RequestCard, action: CardAction): CardActionDraft {
  return {
    type: action,
    generation: card.generation,
    requestId: card.requestId,
    requestVersion: card.requestVersion,
  };
}

/** The receipt for a painted card: its generation, request ID and request version. */
export function cardRenderedCommand(card: RequestCard): CardRenderedDraft {
  return {
    type: 'CardRendered',
    generation: card.generation,
    requestId: card.requestId,
    requestVersion: card.requestVersion,
  };
}

/**
 * The card's controls, in the order of the card table: the primary action, then the alternatives.
 * A control is on only while its command is among the card's actions and the lane is live; every
 * other control is shown off, so that an expired, stale or closed card keeps its controls, disabled.
 */
export function cardControls(card: RequestCard, phase: SessionPhase): readonly CardControl[] {
  const control = (action: CardAction, text: string, itemText: string): CardControl => ({
    action,
    label: text,
    itemText,
    command: phase === 'live' && card.actions.includes(action) ? cardCommand(card, action) : null,
  });
  const name = requestName(card);
  const decline = control('Decline', 'Decline', ` the ${name}`);
  if (isTopic(card)) {
    return [
      control('CloseReview', 'Done', ` with the ${name}`),
      control('Discuss', 'Check with shopper', ` about the ${name}`),
      decline,
    ];
  }
  const label = cardLabel(card);
  const reviewed = control('CloseReview', 'Reviewed, no change', ` for ${label}`);
  const check = control('Discuss', 'Check with shopper', ` about ${label}`);
  switch (card.kind) {
    case 'addItem':
      return [
        control('ApplyRequest', `Add ${card.requestedQuantity}`, ` of ${label}`),
        check,
        decline,
      ];
    case 'setQuantity': {
      const text =
        card.requestedQuantity === null ? 'Change quantity' : `Change to ${card.requestedQuantity}`;
      return [control('ApplyRequest', text, ` for ${label}`), check, decline];
    }
    case 'remove':
      return [
        control('ApplyRequest', `Remove ${card.itemName}`, `, ${card.size}, as requested`),
        check,
        decline,
      ];
    case 'priceReview':
      return [reviewed, check, decline];
    case 'discountReview': {
      const offer = card.offerDiscountPaise;
      const apply =
        offer === null
          ? []
          : [
              control(
                'ApplyRequest',
                `Apply ${formatRupees(offer)} ${card.itemName} discount`,
                ` for ${label}`,
              ),
            ];
      return [...apply, reviewed, check, decline];
    }
  }
}

/** A control's full name, as a screen reader gives it: the label, then the item or the topic. */
export function controlName(control: CardControl): string {
  return `${control.label}${control.itemText}`;
}
