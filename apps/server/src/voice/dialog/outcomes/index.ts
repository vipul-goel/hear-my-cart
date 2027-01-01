import {
  isLineBound,
  isLineChange,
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
import { linesOnBill } from '../../templates/query/bill.js';
import {
  SOLO_RECEIVED_BEFORE,
  queryAnswer,
  requestStatusAnswer,
} from '../../templates/query/index.js';
import { countOnBill } from '../../templates/query/open.js';
import { READ_EVERY_ITEM, readyWords, type ReadingWords } from '../../templates/reading/index.js';
import { APPROVED_WAITING } from '../controller/words.js';
import { lineChangeKey } from '../types.js';
import type {
  CreateOutcomesDialog,
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomeWords,
  OutcomesDialog,
  ReadyUnheard,
} from './types.js';

export type {
  CreateOutcomesDialog,
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomePlace,
  OutcomeWords,
  OutcomesDialog,
  ReadyUnheard,
} from './types.js';

/*
 * The outcomes dialog (docs/FEATURES.md, F06, F08 and section 7.4; docs/EDGE_CASES.md, EC-DELIV,
 * EC-APPR, EC-READY and EC-CALL): the words for every announcement but the two about pairing.
 *
 * - A request's status: one line at the `outcome` priority, worded by the status template
 *   (`requestStatusAnswer`). It gives the `status` place, but no request status names a key now, so
 *   its words are the same in every place. A request that records the line it observed (verified,
 *   or closed as stale) is said under the coalescing key of that write. An addition is not: its words
 *   say nothing of the new line, so they never take the place of a line that does. An addition and a
 *   topic without a line name no item here. APPROVED_PENDING gives no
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
 * - End from READY: the closing words at the `answer` priority, then the call ends. When the line at
 *   Ready was not heard (`ReadyUnheard`), the final bill comes before them, one line at the same
 *   priority: the words of the line at Ready without its first sentence and its last, so how many items
 *   and units there are, what was taken off, and the total, without what was told since in the same
 *   words. It is worded as the announcement is given, from the bill as it was completed, since the link
 *   ends in the same step and the bill cannot be read any more as the line is sent. When it cannot be
 *   read at the announcement either, or everything was told, the closing words come alone.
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
 * While a question waits for its yes (F05, F06). The review total that the caller did not ask for and
 * the line that it no longer stands are said by the call itself (`OutcomeLine.byItself`), so the
 * speech queue keeps them until the question is over. Each is worded then, from the bill as it is, for
 * a shopper who only listens and has heard neither. So of a line that had to wait:
 * - the review total is said only while the basket is ready, or from a view that is not available when
 *   no edit has withdrawn it since. When the basket was marked ready again meanwhile, the last of its
 *   lines is said and no other. Whatever another line has told since, word for word, is left out: the
 *   count, what was taken off, the total. That the basket is marked ready, and the offer, are always
 *   said. Said again on request it is whole;
 * - the line on the edit is said once, and only to a shopper who has heard that the basket was marked
 *   ready (`Known`): to anybody else it would speak of a review total that they never heard, and the
 *   change itself is told by the reading. When the basket is ready again and its line follows, this one
 *   leaves the total to that line, and is not said at all when the total is the one they heard, since
 *   that still stands. It leaves out a total that another line has told since;
 * - once the checkout or the lane has ended neither is said: the words that end the call are the last.
 *   When the checkout was completed they begin with the final bill instead (see "End from READY").
 * Everything that a wording notes is undone when the line has to wait before those words went out
 * (`OutcomeLine.waits`): what the shopper knows, and the total that a status owes for it. So it is for a
 * review total that the platform refused, which nobody heard. One that the caller cut off, and that
 * waits to be said once more, undoes nothing: they may have heard that the basket is ready.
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

/** The key of the write a request observed on its line; undefined when its words tell of none. */
function observedWrite(request: Request): string | undefined {
  if (!isLineChange(request) || request.observed === null) return undefined;
  return lineChangeKey(request.lineId, request.observed.lineVersion);
}

/** The words that end a completed checkout, after the final bill when there are words for it. */
const closingWords = (finalBill: string): OutcomeWords =>
  words(
    [finalBill, CHECKOUT_COMPLETED]
      .filter((text) => text !== '')
      .map((text) => ({ priority: 'answer', render: () => text })),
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

/** What the shopper has heard of the basket being marked ready, as the lines of this dialog told it. */
interface Known {
  /**
   * - `nothing`: no line of this dialog has said anything of it;
   * - `ready`: that it is marked ready;
   * - `withdrawn`: that the review total no longer stands;
   * - `untold`: a review total had to wait and has not been said since, so they do not know of it.
   */
  readonly ready: 'nothing' | 'ready' | 'withdrawn' | 'untold';
  /** The sentence with the total that they heard as the review total; null when it does not stand. */
  readonly total: string | null;
}

/** The review total given last. */
interface LastReview {
  /** Where it comes among the review totals given on this call, from 1. */
  readonly order: number;
  /** Whether it is still to be said of this bill. */
  readonly follows: (view: BasketView) => boolean;
  said: boolean;
}

/** The sentence with the total of this bill, or why it cannot be given. */
const totalOf = (view: BasketView): string => queryAnswer(view, TOTAL);

/**
 * The words at Ready without the sentences that were told already (`told`), and what the rest states of
 * the bill. The first sentence, that the basket is marked ready, always stays, and so does whatever
 * follows the total.
 */
function withoutTold(
  { text, states }: ReadingWords,
  view: BasketView,
  told: (sentence: string) => boolean,
): ReadingWords {
  if (!view.available) return { text, states };
  const total = totalOf(view);
  const first = text.indexOf('.') + 1;
  const at = text.indexOf(total, first);
  if (at === -1) return { text, states };
  const lines = linesOnBill(view);
  const onBill = new Set<unknown>(lines.map(({ lineId }) => lineId));
  const between = text.slice(first, at).trim();
  const counted = lines.length === 0 ? '' : countOnBill(lines).text;
  const count = counted !== '' && between.startsWith(counted) ? counted : '';
  const takenOff = between.slice(count.length).trim();
  const leave = (sentence: string): boolean => sentence !== '' && told(sentence);
  const left = { count: leave(count), takenOff: leave(takenOff), total: leave(total) };
  const kept = [
    text.slice(0, first),
    left.count ? '' : count,
    left.takenOff ? '' : takenOff,
    left.total ? '' : total,
    text.slice(at + total.length).trim(),
  ];
  return {
    text: kept.filter((part) => part !== '').join(' '),
    states: states.filter(({ field, lineId }) => {
      if (field === 'total') return !left.total;
      return lineId === undefined || !(onBill.has(lineId) ? left.count : left.takenOff);
    }),
  };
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
  let known: Known = { ready: 'nothing', total: null };
  let lastReview: LastReview | null = null;
  /** How many times an edit has withdrawn the review total. */
  let withdrawals = 0;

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
    const { requestId, status } = request;
    if (status === 'APPROVED_PENDING') return NOTHING;
    const open = isOpenRequestStatus(status);
    const coalesceKey = observedWrite(request);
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
   * line prices too (`readyWords`). `asked` when the caller brought it. One that had to wait is not
   * said of a basket that is not ready any more, and leaves out what was told since (see the header).
   */
  function reviewTotalLine(asked: boolean): OutcomeLine {
    const withdrawnBefore = withdrawals;
    const self: LastReview = {
      order: (lastReview?.order ?? 0) + 1,
      follows: (view) =>
        !billEnded && (view.available ? view.state === 'READY' : withdrawals === withdrawnBefore),
      said: false,
    };
    lastReview = self;
    let states: readonly Question[] = [];
    /** It had to wait, and has not been said since. */
    let waited = false;
    /** What was known before the words last given; null until there were any. */
    let before: Known | null = null;

    return {
      priority: 'answer',
      place: 'linked',
      offersItems: true,
      ...(asked ? {} : { byItself: true }),
      waits: (unsaid) => {
        waited = true;
        if (unsaid && before !== null) {
          known = before;
          before = null;
          self.said = false;
        }
        if (!self.said && known.ready !== 'ready') known = { ready: 'untold', total: null };
      },
      render: (keyed, view, paused, mayAsk, everyItem, told) => {
        states = [];
        const now = view();
        if (waited && (lastReview !== self || !self.follows(now))) {
          // Asked for again later, it is worded as any other answer is.
          waited = false;
          return '';
        }
        // Nothing says it again once the call ends, so the last sentence is not said then.
        const ends = keyed && !billEnded;
        const offers = ends && mayAsk?.() === true;
        let said = readyWords(now, offers ? 'readItems' : ends ? 'key7' : 'none', everyItem);
        if (mayAsk === undefined || (offers && !said.text.endsWith(READ_EVERY_ITEM))) {
          said = { text: reviewTotalWords(now, ends, !paused), states: statedFrom(now, TOTAL) };
        }
        if (waited && told !== undefined) said = withoutTold(said, now, told);
        ({ states } = said);
        waited = false;
        self.said = true;
        before = known;
        if (self.follows(now)) known = { ready: 'ready', total: totalOf(now) };
        return said.text;
      },
      states: () => states,
    };
  }

  /**
   * The final bill for a shopper who has not heard the line at Ready, from the bill as it is now: the
   * words of that line between its first sentence and its last, without what was told since. Empty when
   * the bill cannot be read, or when all of it was told. No fault here keeps the closing words back.
   */
  function finalBill({ told, counts }: ReadyUnheard): string {
    try {
      const now = facades.query.view();
      if (!now.available) return '';
      // Those words are for a ready basket, which this one was until the step that has just closed it.
      const bill: BasketView = { ...now, state: 'READY' };
      const whole = counts
        ? readyWords(bill, 'none')
        : { text: reviewTotalWords(bill, false), states: [] };
      const { text } = withoutTold(whole, bill, told);
      return text.slice(text.indexOf('.') + 1).trim();
    } catch {
      return '';
    }
  }

  /**
   * The line that the earlier review total no longer stands. Its total is left out while a status
   * line given after it is still to come and would give the total from the view as this line is sent
   * (see the header); that status then owes the total, and this line states nothing. One that had to
   * wait is said only to a shopper who knows of the review total, and it leaves the total out also when
   * the review total of the basket, ready again, follows, or when it was told since.
   */
  function withdrawnLine(): OutcomeLine {
    withdrawals += 1;
    const givenBefore = statusesGiven;
    const reviewsBefore = lastReview?.order ?? 0;
    const self = Symbol('withdrawnLine');
    /** The view the total was last said from; that of a call with no bill when it was left out. */
    let shown = NO_BILL;
    /** It had to wait, and has not been said since. */
    let waited = false;
    /** What was known before this line was said; null until it is. */
    let before: Known | null = null;

    const oweNothing = (): void => {
      for (const { owedTo } of statusesToCome) owedTo.delete(self);
    };

    /** The review total of the basket that was marked ready again after this edit; null when none was. */
    const nextReview = (): LastReview | null =>
      lastReview !== null && lastReview.order > reviewsBefore ? lastReview : null;

    /** Whether the shopper needs this line no more, or never did (see the header). */
    const needless = (now: BasketView): boolean => {
      const next = nextReview();
      if (waited && (billEnded || next?.said === true)) return true;
      // Said before, and now said again.
      if (before !== null) return false;
      if (known.ready === 'untold') return true;
      if (!waited) return false;
      return (
        known.ready === 'withdrawn' || (next?.follows(now) === true && known.total === totalOf(now))
      );
    };

    return {
      priority: 'outcome',
      byItself: true,
      waits: (unsaid) => {
        waited = true;
        if (!unsaid || before === null) return;
        known = before;
        before = null;
        oweNothing();
      },
      render: (_keyed, view, _paused, _mayAsk, _everyItem, told) => {
        const now = view();
        oweNothing();
        shown = NO_BILL;
        if (needless(now)) return '';
        const status = billEnded
          ? undefined
          : statusesToCome.find(
              ({ request, order }) => order > givenBefore && givesTotal(request, now),
            );
        status?.owedTo.add(self);
        const toldElsewhere =
          waited && (nextReview()?.follows(now) === true || told?.(totalOf(now)) === true);
        const alone = status !== undefined || toldElsewhere;
        if (before === null) {
          before = known;
          known = { ready: 'withdrawn', total: null };
        }
        if (!alone) shown = now;
        return alone ? REVIEW_WITHDRAWN : reviewWithdrawnWords(now);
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
      const item = isLineBound(open) ? itemNow(open.lineId) : null;
      lines.push({ priority: 'outcome', render: () => unconfirmedAtLaneEndWords(item) });
    }
    lines.push({ priority: 'answer', render: () => laneEndedWords(reason) });
    return words(lines, 'end');
  }

  const dialog: OutcomesDialog = {
    heard(announcement: OutcomeAnnouncement, asked = false, unheard = null): OutcomeWords {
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
                const bound = request !== null && isLineBound(request) ? request : null;
                const item = bound === null ? null : itemIn(now, bound.lineId);
                // The call says this by itself: what to say, and the key only while speech is paused.
                return closeBlockedWords(action, now, item, keyed, !paused);
              },
            },
          ]);
        }
        case 'basketReady':
          return words([reviewTotalLine(asked)]);
        case 'reviewWithdrawn':
          return words([withdrawnLine()]);
        case 'checkoutCompleted':
          billEnded = true;
          return closingWords(unheard === null ? '' : finalBill(unheard));
        case 'laneEnded':
          return laneEndWords(announcement.reason);
      }
    },
  };
  return Object.freeze(dialog);
};
