import type { BasketView, CallMessage, Question } from '../../../services/facade.js';
import type { SpeechPriority } from '../../session/types.js';
import type { DialogDeps } from '../types.js';

/*
 * The contract between the conversation (`controller/conversation.ts`) and the outcomes dialog:
 * what the call says when a request, the basket or the lane comes to something (docs/FEATURES.md,
 * F06 and section 7.4; docs/TRD.md, sections 6.5, 6.8 and 9.2).
 *
 * The conversation hands the dialog every announcement for the call except the two about pairing
 * (`OutcomeAnnouncement`); no other module gives words for them, though the draft dialog may end a
 * confirmation that one of them overtakes, with its own words about that confirmation. The dialog
 * gives back the words (`OutcomeWords`) and queues nothing itself. The conversation queues each
 * line, in order, through its own view of the session:
 * - at the priority the line gives, and under its coalescing key when it has one. A line about a
 *   register write to a line uses `lineChangeKey(lineId, version)`, the key an alert about the
 *   same write uses, so that the call says that change once (docs/TRD.md, section 9.2);
 * - worded as it is sent (`OutcomeLine.render`), from the call's view read then. A line whose last
 *   sentence says how to hear more gives the place that sentence is queued for
 *   (`OutcomeLine.place`; `controller/key-places.ts`): the sentence is said only while the call is
 *   still in that place, and the render is told whether it is, and whether speech is paused then.
 *   These lines are said by the call itself, so the sentence names what to say, and the key only
 *   while speech is paused. Such a line is never withdrawn: every other sentence of it is said in
 *   order, word for word;
 * - marked as one that the call says by itself when it is (`OutcomeLine.byItself`), so that it does not
 *   come between a question and its yes. The line is told that it has to wait (`OutcomeLine.waits`), and
 *   then asks, as it is worded, what was told meanwhile;
 * then ends the call when the words say so. For `laneEnded` the conversation then has alerts stop
 * following the basket and the resolver forget it, as it does when the link ends.
 *
 * The words are asked for inside a delivery of the bus, so the dialog reads the facades only and
 * takes no step through them (`services/facade.ts`). A fault in reading the announcement or the
 * request facade while the words are given is thrown on: the conversation logs it as a failed step
 * (`message`) and says nothing for that announcement. For `laneEnded` the conversation still ends
 * the call then, with nothing said of its own, and alerts stop and the resolver forgets as above. A
 * fault in reading the view then, for the name of an item, only leaves the name out.
 */

/** An announcement queued for one call, as its session facade delivers it. */
type CallAnnouncement = Extract<CallMessage, { readonly kind: 'announcement' }>['announcement'];

/** The announcements the outcomes dialog alone answers: every one but the two about pairing. */
export type OutcomeAnnouncement = Extract<
  CallAnnouncement,
  {
    readonly kind:
      | 'requestStatus'
      | 'receiptOutstanding'
      | 'approvedWaiting'
      | 'closeBlocked'
      | 'basketReady'
      | 'reviewWithdrawn'
      | 'checkoutCompleted'
      | 'laneEnded';
  }
>;

/**
 * The place a line's last sentence that says how to hear more is queued for
 * (`controller/key-places.ts`): `linked`, the linked call; `paused`, speech paused outside the
 * keypad menu; `status`, outside the keypad menu and a draft's readback.
 */
export type OutcomePlace = 'linked' | 'paused' | 'status';

/** One line to say for an announcement. */
export interface OutcomeLine {
  readonly priority: SpeechPriority;
  /** The coalescing key of the register write the line is about, when it is about one. */
  readonly coalesceKey?: string;
  /**
   * The place of its last sentence, when that sentence says how to hear more, by a key or in words;
   * none when no sentence does.
   */
  readonly place?: OutcomePlace;
  /**
   * The words, rendered each time the line is sent. `keyed` is true when the last sentence, which
   * says how to hear more, is said, and always true for a line with no place. `view` reads the
   * call's view of its basket then; words from a view that is not available state no fact about the
   * bill. `paused` says whether speech is paused then: that sentence names the key only while it
   * is, and otherwise what to say. Empty words say nothing for the line: so it is for a line about
   * a state the request has left. A line may give other words once it has been rendered, so it is
   * rendered only to send it.
   *
   * `mayAsk` is given on a call that reads its bill by itself, and tells whether the line may end by
   * asking something of its own, since a yes said next would be taken up. It is asked once the view
   * was read, as reading the view can end what waits for a yes. Left out on any other call.
   *
   * `everyItem` is true while the call reads every item and every change of the bill by itself
   * (`ReadingDialog.readsItems`). It changes no words, only what they rest on (`states`).
   *
   * `told` is given for a line that had to wait (`waits`): whether another line has told this sentence
   * since, word for word, and was not cut off before its end as far as that is known.
   */
  readonly render: (
    keyed: boolean,
    view: () => BasketView,
    paused: boolean,
    mayAsk?: () => boolean,
    everyItem?: boolean,
    told?: (sentence: string) => boolean,
  ) => string;
  /**
   * True on the review total: with `mayAsk` it can end by offering to read every item. The line is
   * then a question of the call's own (`Utterance.asksBack`), and a yes to it reads the bill. Whether
   * it is one is known from the words alone, each time they are given.
   */
  readonly offersItems?: true;
  /**
   * True on a line that the call says by itself and that waits until a question to the caller is
   * answered (`Utterance.byItself`): the review total, unless the caller asked for it, and the line that
   * the earlier review total no longer stands. A review total that is said again after it was cut off is
   * one in any case, which the conversation sees to.
   */
  readonly byItself?: true;
  /**
   * On such a line, and on every review total: it is told each time that it has to wait, as it is queued
   * while a confirmation is pending, and as the speech queue passes it over for one
   * (`Utterance.heldBack`); and a review total as it was refused, and as it is queued again after it was
   * cut off. `unsaid` is true when it had its words by then, and nobody heard any of them, as they did
   * not go out or were refused. It takes notes alone.
   */
  readonly waits?: (unsaid: boolean) => void;
  /**
   * What the words last rendered state of the bill (`Utterance.states`), from the view that
   * rendering read: for a request's status, the review total, and the notice that the review total
   * no longer stands. None when they give no such fact, as when that notice leaves its total to the
   * request's status that follows it. Left out on every other line.
   */
  readonly states?: () => readonly Question[];
  /** On the status of a verified request: when it was settled so (`Utterance.verifiedAt`). */
  readonly verifiedAt?: number;
}

/** The words for one announcement. */
export interface OutcomeWords {
  /** Said in this order. None: the call says nothing for the announcement. */
  readonly lines: readonly OutcomeLine[];
  /**
   * `end`: once the lines are queued, the conversation asks the session to end the call, which
   * sends the speech still waiting, alerts excepted, then ends it. From then on the conversation's
   * view of the session drops each line queued later that the queue would send after these lines
   * (`controller/watched-session.ts`, "The end of the call"), and once the end has been sent the
   * queue drops every later line itself. The view's `repeat` then says nothing and gives null.
   * `stay`: the call goes on.
   */
  readonly then: 'stay' | 'end';
}

/** What the final bill goes by, when the checkout is completed and the line at Ready was not heard. */
export interface ReadyUnheard {
  /**
   * Whether another line has told this sentence since the line at Ready had to wait or was cut off, word
   * for word, and was not cut off before its end as far as that is known.
   */
  readonly told: (sentence: string) => boolean;
  /**
   * True on a call that reads its bill by itself: its line at Ready says how many items there are and
   * what was taken off, and not the total alone.
   */
  readonly counts: boolean;
}

/** The outcomes dialog of one call. */
export interface OutcomesDialog {
  /**
   * The words for one announcement, given as it arrives. Queues nothing. `asked` is true when a key or
   * words of the caller brought it, as 8 and "I'm finished" bring the review total in a solo demo: the
   * line is then an answer, and waits for nothing (`OutcomeLine.byItself`). `unheard` is given when the
   * line at Ready that was queued last had to wait and was never sent, or was cut off and not said again,
   * and the caller has not heard the whole bill instead: as the checkout is completed, the final bill
   * then comes before the closing words. It is null or left out otherwise, and changes the words of no
   * other announcement.
   */
  heard(
    announcement: OutcomeAnnouncement,
    asked?: boolean,
    unheard?: ReadyUnheard | null,
  ): OutcomeWords;
}

/** Builds the outcomes dialog of one call. */
export type CreateOutcomesDialog = (deps: DialogDeps) => OutcomesDialog;
