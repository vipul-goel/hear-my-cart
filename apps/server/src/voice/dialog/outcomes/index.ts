import {
  isOpenRequestStatus,
  type LineId,
  type Request,
  type RequestId,
  type RequestStatus,
} from '@hear-my-cart/contracts';

import type { BasketView, Question, SpokenItem } from '../../../services/facade.js';
import { statedByStatus, statedFrom } from '../../session/facts/index.js';
import {
  CHECKOUT_COMPLETED,
  RECEIPT_OUTSTANDING,
  closeBlockedWords,
  laneEndedWords,
  reviewTotalWords,
  reviewWithdrawnWords,
  unconfirmedAtLaneEndWords,
  type LaneEndReason,
} from '../../templates/outcomes/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { APPROVED_WAITING } from '../controller/words.js';
import { lineChangeKey } from '../types.js';
import type {
  CreateOutcomesDialog,
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomeWords,
  OutcomesDialog,
} from './types.js';

export type {
  CreateOutcomesDialog,
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomePlace,
  OutcomeWords,
  OutcomesDialog,
} from './types.js';

/*
 * The outcomes dialog (docs/FEATURES.md, F06, F08 and section 7.4; docs/EDGE_CASES.md, EC-DELIV,
 * EC-APPR, EC-READY and EC-CALL): the words for every announcement but the two about pairing.
 *
 * - A request's status: one line at the `outcome` priority, worded by the status template
 *   (`requestStatusAnswer`), for the `status` place, as the receipt in a solo demo ends with
 *   "Press 9 to have them review it.". A request that records the line it observed (verified, or
 *   closed as stale) is said under the coalescing key of that write. APPROVED_PENDING gives no
 *   line: an approval is said only by the notice two seconds later, and not at all when the
 *   register confirms within those two seconds (EC-APPR-01); the domain never announces it as a
 *   status.
 * - The receipt notice, the approval notice and a refused Ready or End: one `outcome` line each.
 *   The refusal is worded from the view as it is sent: that the basket cannot be marked ready yet
 *   only for a refused Ready while the basket is scanning; otherwise that the checkout cannot be
 *   finished yet, which stays true in every state while a request is open. It names the open
 *   request's item from the view, and its last sentence, "Press 6 for its status.", is for the
 *   `linked` place, where 6 gives the status.
 * - Ready: the review total, one line at the `answer` priority, so that 7 says it again, worded
 *   from the bill as it is then; its last sentence, "Press 7 to hear it again.", is for the `linked`
 *   place, and is not said once the lane or the checkout has ended, as 7 does nothing once the call
 *   ends. An edit after Ready: one `outcome` line, that the earlier review total no longer stands,
 *   with the total now.
 * - End from READY: the closing words at the `answer` priority, then the call ends.
 * - The end of the lane: when the request open as the lane ends was approved and the register has
 *   not confirmed the change, first an `outcome` line that says so, naming its item; then the words
 *   to pair again, at the `answer` priority, and the call ends. At that priority they follow every
 *   `outcome` line still waiting as the call ends, such as the status of a request the lane's end
 *   expired, which arrives after the announcement in the same step.
 *
 * A line about a request's open state is said only while the request still stands in that state as
 * the line is sent, so that a line sent late, replayed or copied never tells a state the request
 * has left: the request facade's latest request must be that request, in that state. When the
 * facade gives no request or cannot be read, the line is said, as it was true when announced. Two
 * lines are the exceptions. The line that a change is uncertain is said whatever came after it the
 * first time it is rendered, so that the state is heard when the request settles in the same step.
 * Rendered again, it is said only while the request still stands, as the other lines are. A line
 * is rendered again when it was cut into, kept and is said again; when it is copied after a
 * platform error; and when the socket refused it, as a refused line goes back to the head of the
 * queue and is tried again at a later flush, though nothing is sent once the socket has closed:
 * the queue renders a line each time it tries to send it. In a solo demo, the line that the
 * simulated cashier received the request, sent once the request has left DELIVERED, gives its
 * first sentence alone, which stays true, and never "Press 9 to have them review it.". Once the
 * lane has ended, no line about an open state is said. Once the lane or the checkout has ended, a
 * status is worded as for a call with no bill: no item, no amount and no offer of a new request.
 *
 * The announcement is read as the words are given, and so is the open request as the lane ends, so
 * a fault in either is thrown on; the lane is still taken as ended for every line sent after that.
 * The item named as the lane ends is read then too, from the view, since the link ends in the same
 * step; a fault there leaves the item out.
 */

/** The view of a call with no bill. */
const NO_BILL: BasketView = Object.freeze({ available: false, reason: 'notLinked' });

const TOTAL: Question = Object.freeze({ field: 'total' });

const NOTHING: OutcomeWords = Object.freeze({ lines: Object.freeze([]), then: 'stay' });

/** The words for one announcement: these lines, in order, then what the call does. */
function words(lines: readonly OutcomeLine[], then: OutcomeWords['then'] = 'stay'): OutcomeWords {
  return Object.freeze({ lines: Object.freeze(lines.map((line) => Object.freeze(line))), then });
}

/** The item of the line with this ID in the view, on the bill or removed; null when not there. */
function itemIn(view: BasketView, lineId: LineId): SpokenItem | null {
  if (!view.available) return null;
  const line =
    view.lines.find((found) => found.lineId === lineId) ??
    view.removed.find((found) => found.lineId === lineId);
  return line === undefined ? null : line.item;
}

const CLOSING: OutcomeWords = words(
  [{ priority: 'answer', render: () => CHECKOUT_COMPLETED }],
  'end',
);

export const createOutcomesDialog: CreateOutcomesDialog = ({ facades }) => {
  /** The lane has ended: no line about a request's open state is said from now on. */
  let laneEnded = false;
  /** The lane or the checkout has ended: a request's status is worded as for a call with no bill. */
  let billEnded = false;

  /**
   * The request a line about an open state is about, as the line is sent:
   * - false, as the line no longer stands, once the lane has ended, or when the call's latest
   *   request is another request, or this one in a state `standsIn` does not accept;
   * - that request, when it is the latest and in such a state;
   * - null, and the line is said, when the request facade gives no request or cannot be read.
   */
  function standing(
    requestId: RequestId,
    standsIn: (status: RequestStatus) => boolean,
  ): Request | null | false {
    if (laneEnded) return false;
    let latest: Request | null;
    try {
      latest = facades.request.latest();
    } catch {
      return null;
    }
    if (latest === null) return null;
    return latest.requestId === requestId && standsIn(latest.status) ? latest : false;
  }

  /** The item of a line in the view now; null when it is not there or the view cannot be read. */
  function itemNow(lineId: LineId): SpokenItem | null {
    try {
      return itemIn(facades.query.view(), lineId);
    } catch {
      return null;
    }
  }

  /**
   * The line that a request was received, sent once the request has left DELIVERED: in a solo
   * demo, its first sentence alone, "The simulated cashier received your request.", which stays
   * true, and never "Press 9 to have them review it."; nothing on a staffed call, whose "Your
   * request is on the cashier’s screen." no longer holds, nor from a view that cannot say which
   * the call is.
   */
  function receivedAlone(request: Request, view: () => BasketView): string {
    const now = billEnded ? NO_BILL : view();
    return now.available && now.mode === 'solo' ? requestStatusAnswer(request, now, false) : '';
  }

  function statusWords(request: Request): OutcomeWords {
    const { requestId, lineId, status, observed } = request;
    if (status === 'APPROVED_PENDING') return NOTHING;
    const open = isOpenRequestStatus(status);
    /** Whether the line has been rendered: the queue renders it each time it tries to send it. */
    let rendered = false;
    /** The view the status was last worded from. */
    let shown = NO_BILL;
    return words([
      {
        priority: 'outcome',
        ...(observed === null ? {} : { coalesceKey: lineChangeKey(lineId, observed.lineVersion) }),
        place: 'status',
        render: (keyed, view) => {
          const first = !rendered;
          rendered = true;
          if (open) {
            if (laneEnded) return '';
            // The first time, the line that a change is uncertain is said whatever came after it,
            // so that the state is heard when the request settles in the same step.
            const exempt = status === 'UNCERTAIN' && first;
            if (!exempt && standing(requestId, (now) => now === status) === false) {
              return status === 'DELIVERED' ? receivedAlone(request, view) : '';
            }
          }
          shown = billEnded ? NO_BILL : view();
          return requestStatusAnswer(request, shown, keyed);
        },
        states: () => statedByStatus(request, shown),
      },
    ]);
  }

  /**
   * A line worded from the view, with the answer to the total in it: it states the total when that
   * answer does (`statedFrom`), so not while the store's prices or discounts are incomplete.
   */
  function totalLine(
    line: Pick<OutcomeLine, 'priority' | 'place'>,
    worded: (view: BasketView, keyed: boolean) => string,
  ): OutcomeLine {
    let shown = NO_BILL;
    return {
      ...line,
      render: (keyed, view) => {
        shown = view();
        return worded(shown, keyed);
      },
      states: () => statedFrom(shown, TOTAL),
    };
  }

  function laneEndWords(reason: LaneEndReason): OutcomeWords {
    laneEnded = true;
    billEnded = true;
    const open = facades.request.open();
    const lines: OutcomeLine[] = [];
    if (open !== null && (open.status === 'APPROVED_PENDING' || open.status === 'UNCERTAIN')) {
      const item = itemNow(open.lineId);
      lines.push({ priority: 'outcome', render: () => unconfirmedAtLaneEndWords(item) });
    }
    lines.push({ priority: 'answer', render: () => laneEndedWords(reason) });
    return words(lines, 'end');
  }

  const dialog: OutcomesDialog = {
    heard(announcement: OutcomeAnnouncement): OutcomeWords {
      switch (announcement.kind) {
        case 'requestStatus':
          return statusWords(announcement.request);
        case 'receiptOutstanding': {
          const { requestId } = announcement;
          return words([
            {
              priority: 'outcome',
              render: () =>
                standing(requestId, (now) => now === 'QUEUED') === false ? '' : RECEIPT_OUTSTANDING,
            },
          ]);
        }
        case 'approvedWaiting': {
          const { requestId } = announcement;
          return words([
            {
              priority: 'outcome',
              render: () =>
                standing(requestId, (now) => now === 'APPROVED_PENDING') === false
                  ? ''
                  : APPROVED_WAITING,
            },
          ]);
        }
        case 'closeBlocked': {
          const { requestId, action } = announcement;
          return words([
            {
              priority: 'outcome',
              place: 'linked',
              render: (keyed, view) => {
                const request = standing(requestId, isOpenRequestStatus);
                if (request === false) return '';
                const now = view();
                const item = request === null ? null : itemIn(now, request.lineId);
                return closeBlockedWords(action, now, item, keyed);
              },
            },
          ]);
        }
        case 'basketReady':
          return words([
            totalLine({ priority: 'answer', place: 'linked' }, (view, keyed) =>
              // 7 does nothing once the call ends, so the key sentence is not said then.
              reviewTotalWords(view, keyed && !billEnded),
            ),
          ]);
        case 'reviewWithdrawn':
          return words([totalLine({ priority: 'outcome' }, (view) => reviewWithdrawnWords(view))]);
        case 'checkoutCompleted':
          billEnded = true;
          return CLOSING;
        case 'laneEnded':
          return laneEndWords(announcement.reason);
      }
    },
  };
  return Object.freeze(dialog);
};
