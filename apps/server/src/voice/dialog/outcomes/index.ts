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
  REVIEW_WITHDRAWN,
  closeBlockedWords,
  laneEndedWords,
  reviewTotalWords,
  reviewWithdrawnWords,
  unconfirmedAtLaneEndWords,
  withTotalNow,
  type LaneEndReason,
} from '../../templates/outcomes/index.js';
import { SOLO_RECEIVED_BEFORE, requestStatusAnswer } from '../../templates/query/index.js';
import { READ_EVERY_ITEM, readyWords } from '../../templates/reading/index.js';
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
 *   (`requestStatusAnswer`). It gives the `status` place, but no request status names a key now, so
 *   its words are the same in every place. A request that records the line it observed (verified,
 *   or closed as stale) is said under the coalescing key of that write. APPROVED_PENDING gives no
 *   line: an approval is said only by the notice two seconds later, and not at all when the
 *   register confirms within those two seconds (EC-APPR-01); the domain never announces it as a
 *   status.
 * - The receipt notice, the approval notice and a refused Ready or End: one `outcome` line each.
 *   The refusal is worded from the view as it is sent: that the basket cannot be marked ready yet
 *   only for a refused Ready while the basket is scanning; otherwise that the checkout cannot be
 *   finished yet, which stays true in every state while a request is open. It names the open
 *   request's item from the view, and its last sentence, "You can ask for its status.", or "Press
 *   6 for its status." while speech is paused as it is sent, is for the `linked` place, where the
 *   status can be had.
 * - Ready: the review total, one line at the `answer` priority, so that 7 says it again, worded
 *   from the bill as it is then. On a call that reads its bill by itself, as every call does, it says
 *   how many items and units are on the bill, what was taken off, and the total (`readyWords`), and
 *   its last sentence is the question "Shall I read every item?" while a yes would be taken up as it
 *   is sent (`mayAsk`), and otherwise "Press 7 to hear it again.", as while speech is paused. When a
 *   yes would be taken up but there is no item to read out, as from a view that is not available, and
 *   on a call that does not read its bill, it gives the total alone, or why there is none, and its last
 *   sentence is "Say repeat to hear it again.", or the key while speech is paused as it is sent.
 *   The last sentence is for the `linked` place, and is not said once the lane or the checkout has
 *   ended, as nothing is said again or read out once the call ends. An edit after Ready: one
 *   `outcome` line, that the earlier review total no longer stands, with the total now, but for a
 *   total that the next line gives (below).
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
 * simulated cashier received the request, sent once the request has left DELIVERED, says only that
 * it was received, which stays true, and not that it is being checked. Once the
 * lane has ended, no line about an open state is said. Once the lane or the checkout has ended, a
 * status is worded as for a call with no bill: no item, no amount and no offer of a new request.
 *
 * The total is said once when a request is applied on a ready basket. Two lines are then given in
 * one step: that the earlier review total no longer stands, and the request's status, whose words
 * end with the total. The first leaves its total out while the second is still to come and would
 * give the total. Both are decided each time the first is rendered, from the view then:
 * - still to come: the status was given after the first line and has not been rendered yet. The
 *   queue sends the outcomes in their order, so such a status follows, after the hold for its write.
 *   One rendered already does not count, so the first line, said again after it, has its total. Nor
 *   does one whose place in the queue a later status under the same key has taken;
 * - would give the total: its words from this view state it (`statedByStatus`). So the first line
 *   keeps its total before a change made by hand, a request that came to nothing, a bill that is not
 *   available or whose prices or discounts are incomplete, and once the lane or the checkout ended.
 * Whenever this cannot be told, the first line has its total: the caller may hear it twice.
 *
 * A first line sent without its total cannot be taken back, and the bill may change before the
 * status is sent. So the status then owes the total: each time it is said and its own words do not
 * state the total, it ends with the total now, or with why there is none unless its words already
 * say that bill details are unavailable. Nothing is added once the lane or the checkout has ended.
 * A later status that takes its place in the queue owes the total instead. When the first line is
 * said again before the status has been rendered, and has its total this time, the status owes
 * nothing; once it has been rendered, what it owes stays. Each line states the total only when it
 * said it.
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

/** A request's status whose line was given and has not been rendered yet. */
interface StatusToCome {
  readonly request: Request;
  readonly coalesceKey: string | undefined;
  /** Where its line comes among the status lines given on this call, from 1. */
  readonly order: number;
  /** The lines about the review total that left their total to this one: while any, it owes it. */
  readonly owedTo: Set<symbol>;
}

/** Whether the line for this status, worded from this view, gives the total. */
function givesTotal(request: Request, view: BasketView): boolean {
  try {
    return statedByStatus(request, view).some(({ field }) => field === 'total');
  } catch {
    return false;
  }
}

export const createOutcomesDialog: CreateOutcomesDialog = ({ facades }) => {
  /** The lane has ended: no line about a request's open state is said from now on. */
  let laneEnded = false;
  /** The lane or the checkout has ended: a request's status is worded as for a call with no bill. */
  let billEnded = false;
  /** How many status lines have been given. */
  let statusesGiven = 0;
  /** The status lines given and not rendered yet. */
  let statusesToCome: readonly StatusToCome[] = [];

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
   * demo, "The simulated cashier received your request.", which stays true; nothing on a staffed
   * call, whose "Your request is on the cashier’s screen." no longer holds, nor from a view that
   * cannot say which the call is.
   */
  function receivedBefore(view: () => BasketView): string {
    const now = billEnded ? NO_BILL : view();
    return now.available && now.mode === 'solo' ? SOLO_RECEIVED_BEFORE : '';
  }

  function statusWords(request: Request): OutcomeWords {
    const { requestId, lineId, status, observed } = request;
    if (status === 'APPROVED_PENDING') return NOTHING;
    const open = isOpenRequestStatus(status);
    const coalesceKey = observed === null ? undefined : lineChangeKey(lineId, observed.lineVersion);
    const verifiedAt = status === 'VERIFIED' ? request.timestamps.closedAt : null;
    statusesGiven += 1;
    // Under one key the queue keeps the later line alone, which then owes what the other owed.
    const replaced = statusesToCome.filter(
      (other) => coalesceKey !== undefined && other.coalesceKey === coalesceKey,
    );
    const toCome: StatusToCome = {
      request,
      coalesceKey,
      order: statusesGiven,
      owedTo: new Set(replaced.flatMap(({ owedTo }) => [...owedTo])),
    };
    statusesToCome = [...statusesToCome.filter((other) => !replaced.includes(other)), toCome];
    /** Whether the line has been rendered: the queue renders it each time it tries to send it. */
    let rendered = false;
    /** The view the status was last worded from. */
    let shown = NO_BILL;
    /** Whether the total it owes was added to the words last rendered. */
    let totalAdded = false;
    return words([
      {
        priority: 'outcome',
        ...(coalesceKey === undefined ? {} : { coalesceKey }),
        ...(verifiedAt === null ? {} : { verifiedAt }),
        place: 'status',
        render: (_keyed, view) => {
          const first = !rendered;
          rendered = true;
          totalAdded = false;
          statusesToCome = statusesToCome.filter((other) => other !== toCome);
          if (open) {
            if (laneEnded) return '';
            // The first time, the line that a change is uncertain is said whatever came after it,
            // so that the state is heard when the request settles in the same step.
            const exempt = status === 'UNCERTAIN' && first;
            if (!exempt && standing(requestId, (now) => now === status) === false) {
              return status === 'DELIVERED' ? receivedBefore(view) : '';
            }
          }
          shown = billEnded ? NO_BILL : view();
          const outcome = requestStatusAnswer(request, shown);
          totalAdded = !billEnded && toCome.owedTo.size > 0 && !givesTotal(request, shown);
          return totalAdded ? withTotalNow(outcome, shown) : outcome;
        },
        states: () => {
          const stated = statedByStatus(request, shown);
          return totalAdded ? [...stated, ...statedFrom(shown, TOTAL)] : stated;
        },
      },
    ]);
  }

  /**
   * The review total, worded from the view as it is sent (see the header). It states what its words
   * give of the bill: the total alone, on a call that does not read the bill and when there is no item
   * to read out, when the answer to the total states it (`statedFrom`), so not while the store's
   * prices or discounts are incomplete. While every item is read as it is sent, its count rests on the
   * line prices too (`readyWords`).
   */
  function reviewTotalLine(): OutcomeLine {
    let states: readonly Question[] = [];
    return {
      priority: 'answer',
      place: 'linked',
      offersItems: true,
      render: (keyed, view, paused, mayAsk, everyItem) => {
        const now = view();
        // Nothing says it again once the call ends, so the last sentence is not said then.
        const ends = keyed && !billEnded;
        const offers = ends && mayAsk?.() === true;
        const said = readyWords(now, offers ? 'readItems' : ends ? 'key7' : 'none', everyItem);
        if (mayAsk === undefined || (offers && !said.text.endsWith(READ_EVERY_ITEM))) {
          states = statedFrom(now, TOTAL);
          return reviewTotalWords(now, ends, !paused);
        }
        ({ states } = said);
        return said.text;
      },
      states: () => states,
    };
  }

  /**
   * The line that the earlier review total no longer stands. Its total is left out while a status
   * line given after it is still to come and would give the total from the view as this line is sent
   * (see the header); that status then owes the total, and this line states nothing.
   */
  function withdrawnLine(): OutcomeLine {
    const givenBefore = statusesGiven;
    const self = Symbol('withdrawnLine');
    /** The view the total was last said from; that of a call with no bill when it was left out. */
    let shown = NO_BILL;
    return {
      priority: 'outcome',
      render: (_keyed, view) => {
        const now = view();
        for (const { owedTo } of statusesToCome) owedTo.delete(self);
        const follows = billEnded
          ? undefined
          : statusesToCome.find(
              ({ request, order }) => order > givenBefore && givesTotal(request, now),
            );
        follows?.owedTo.add(self);
        shown = follows === undefined ? now : NO_BILL;
        return follows === undefined ? reviewWithdrawnWords(now) : REVIEW_WITHDRAWN;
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
              render: (keyed, view, paused) => {
                const request = standing(requestId, isOpenRequestStatus);
                if (request === false) return '';
                const now = view();
                const item = request === null ? null : itemIn(now, request.lineId);
                // The call says this by itself: what to say, and the key only while speech is paused.
                return closeBlockedWords(action, now, item, keyed, !paused);
              },
            },
          ]);
        }
        case 'basketReady':
          return words([reviewTotalLine()]);
        case 'reviewWithdrawn':
          return words([withdrawnLine()]);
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
