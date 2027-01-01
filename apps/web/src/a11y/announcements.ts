import type {
  PairingOfferId,
  RequestCard,
  RequestId,
  RequestStatus,
} from '@hear-my-cart/contracts';

import { pendingCallerAnnouncement } from '../components/pairing/pairing.js';
import {
  closedWhileDisconnectedText,
  isNewRequest,
  requestSummary,
  statusText,
} from '../components/requests/cards.js';
import type { PairingOfferView } from '../state/view.js';

/*
 * What the register's live region says (docs/TRD.md section 12, docs/FEATURES.md F09): a card
 * that arrives, with its item and size, what was asked and its status, or with its topic and the
 * item if the topic is about one; each change of a card's status; a request that closed while the
 * register was disconnected, once; and a pending caller, once. A card that comes back unchanged
 * after a reconnect is not announced again. A refused command is said in the status region of its
 * section, not here. The pairing code is never read here: nothing below has it.
 */

/** Added to a text the same as the last one, so that the region still changes. */
export const NO_BREAK_SPACE = ' ';

/** Said when a card arrives: "New request" while it awaits the first decision, as on the card. */
export function cardArrivalAnnouncement(card: RequestCard): string {
  const opening = isNewRequest(card) ? 'New request' : 'Request';
  return `${opening}: ${requestSummary(card)}. Status: ${statusText(card)}`;
}

/**
 * Said when a card's status changes. When its controls were on before and are off now, it also
 * says so (docs/EDGE_CASES.md EC-A11Y-08).
 */
export function cardChangeAnnouncement(card: RequestCard, controlsWereOn: boolean): string {
  const off = controlsWereOn && card.actions.length === 0 ? ' Its controls are now disabled.' : '';
  return `Request updated: ${requestSummary(card)}. Status: ${statusText(card)}${off}`;
}

/** What the announcements are worked out from. */
export interface AnnouncementInput {
  readonly cards: readonly RequestCard[];
  readonly closedWhileDisconnected: readonly RequestCard[];
  readonly pairingOffer: PairingOfferView | null;
  readonly serverClockOffsetMs: number;
}

/** The live region's memory of what it already said, for the life of the page. */
export interface Announcements {
  /**
   * The text to put in the live region after the view changed to `input`, or null when there is
   * nothing new to say. Several things to say at once are said in one text, in screen order. A text
   * the same as the last one gets a trailing no-break space, so that the region still changes and a
   * screen reader reads it again.
   */
  next(input: AnnouncementInput): string | null;
}

/** What the region last said about a request. */
interface Heard {
  readonly status: RequestStatus;
  /** Whether the card offered the cashier any action. */
  readonly controlsOn: boolean;
}

export function createAnnouncements(): Announcements {
  const heard = new Map<RequestId, Heard>();
  /** The pending callers already announced. */
  const offers = new Set<PairingOfferId>();
  /** The requests already announced as closed while the register was disconnected. */
  const closed = new Set<RequestId>();
  let last: string | null = null;
  return {
    next({ cards, closedWhileDisconnected, pairingOffer, serverClockOffsetMs }) {
      const messages: string[] = [];
      // The Pairing section comes before the Requests section on the screen.
      if (pairingOffer !== null && !offers.has(pairingOffer.offerId)) {
        offers.add(pairingOffer.offerId);
        messages.push(pendingCallerAnnouncement(pairingOffer, serverClockOffsetMs));
      }
      for (const card of closedWhileDisconnected) {
        if (closed.has(card.requestId)) continue;
        closed.add(card.requestId);
        messages.push(closedWhileDisconnectedText(card));
      }
      for (const card of cards) {
        const before = heard.get(card.requestId);
        if (before === undefined) {
          messages.push(cardArrivalAnnouncement(card));
        } else if (before.status !== card.status) {
          messages.push(cardChangeAnnouncement(card, before.controlsOn));
        }
        heard.set(card.requestId, { status: card.status, controlsOn: card.actions.length > 0 });
      }
      if (messages.length === 0) return null;
      const text = messages.join(' ');
      last = text === last ? `${text}${NO_BREAK_SPACE}` : text;
      return last;
    },
  };
}
