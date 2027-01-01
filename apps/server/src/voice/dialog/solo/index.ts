import { isTerminalRequestStatus, type Request, type RequestId } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { FlowSession } from '../../session/types.js';
import type { OutcomeAnnouncement, OutcomeWords } from '../outcomes/types.js';
import type { DialogDeps } from '../types.js';
import { createScans } from './scans.js';
import { ASK_ANOTHER, ASK_ANOTHER_PAUSED, SOLO_FINISHED } from './words.js';

/*
 * What a call says and does only in a solo demo, beside the dialogs that every call has
 * (docs/FEATURES.md, F06, "Solo mode"): the scans of the simulated cashier, which fill the empty bill
 * one item at a time, the start of its review, what comes after a resolved request, and the quiet
 * after the review total that ends the call.
 *
 * The conversation (`controller/conversation.ts`) tells this dialog of nothing until the call is in
 * its solo demo, and never of a staffed call, so a staffed call has none of its timers. The keys 8
 * and 9, and a caller who says that they are finished, are not its own: the conversation takes them
 * to the session facade, and what the simulated cashier then does comes as announcements. Only when
 * the caller was finished before the last scan does this dialog bring the review total itself.
 *
 * The scans. When the next item is scanned, what holds it back, and what becomes of a caller who is
 * finished before the last scan, is all in `scans.ts`.
 *
 * The review that begins by itself. The simulated cashier decides nothing without a signal. So that
 * a caller who only speaks gets a decision, this dialog gives the signal of 9 (`advance`) once the
 * caller has had time to withdraw the request: `REVIEW_AFTER_MS` after the request was received, or
 * after the receipt line and any other line said since is over (`SoloCall.spokenBy`), or after the
 * last sign of the caller (`input`), whichever comes last. A receipt line that is never said counts
 * for nothing. The review does not begin while an offer to withdraw waits for its answer, nor while
 * the call still works out what the caller said (`SoloCall.workingOut`): the dialog looks again
 * every `REVIEW_HELD_MS`. `REVIEW_AT_LATEST_MS` after the receipt only an offer that waits still
 * holds it back, so that noise near the phone cannot do so for ever. A review that an offer held
 * back begins `OFFER_ANSWERED_MS` after the offer was seen to have ended, so that the caller hears
 * how it ended before the outcome of the review, which would otherwise be sent first.
 * There is one review for a request. None begins once the request was decided or closed, once 9 has
 * begun it (`reviewBegan`), or once the dialog was stopped. The simulated cashier judges the signal
 * again as it takes it, and may refuse it: the caller asked for nothing, so nothing is said and
 * nothing is logged for that. When it cannot be told whether the review may begin, because a read
 * failed, the dialog looks again after another `REVIEW_AFTER_MS`. It does the same when the signal
 * itself fails, for as long as the request still waits, since the caller was told that the request
 * is being checked; each of the two failures is logged once for a request.
 *
 * After a resolved request, however it closed, one line follows the request's outcome: "Ask about
 * another item, or say, I'm finished." While speech is paused, when whatever the caller says is
 * dropped, it is "Speech is paused. Press star to resume, or 8 for the review total." in its place.
 * The line belongs to that outcome, so it is sent after it also while the outcome waits out its
 * coalescing window. It is not said where neither "I'm finished" nor 8 would give a review total,
 * or where speech and keys are taken for something else. Which words it has, and whether it is
 * said, is decided each time it is about to be sent. Paused or not, it is not said:
 * - the first time, when the keypad menu was open or a confirmation waited for its answer once the
 *   closing of the request had been handled, or when the call has gone to either since, also if it
 *   has come back. An offer to withdraw the request ends as the request closes, so it does not
 *   count;
 * - when it would be said again, after the caller cut into it or after a platform error, while the
 *   call is in the keypad menu or a confirmation then;
 * - while a request is open;
 * - while a review total asked for after the line was queued is still to be said;
 * - once the dialog was stopped.
 * Nor is it said when one of these, or whether speech is paused, cannot be told, because a read
 * failed. A line not said is dropped: it does not come later either, also not once the menu is
 * left. The outcome is a line of its own, and none of this takes anything from it.
 *
 * Whether the review total is still to be said is told by `reviewTotalSaid` and the speech queue. One
 * that was rendered with its offer and its total, on a checkout marked ready, is told, and counts as
 * said, also if it then could not be sent. The offer is to read every item, or to say the words
 * again. Any other is not told: one said without its offer, without a total, or on a checkout no
 * longer marked ready, and one never said, because it could not be queued or worded. None of these
 * stays in the queue, so when nothing waits there none is to come. But when another line waits behind
 * this one as it is about to be sent, such a review total still counts as to come, and the outcome is
 * said without this line. That lasts until a review total is next told as said, and holds only for a
 * line that was queued before the review total was announced. A review total that waited for the answer
 * to a question stays in the queue until then, and is to come as long. When nothing was left to say of
 * it by then, as of a checkout that is not ready any more, that is told (`reviewTotalDropped`), and
 * none is to come from then on.
 *
 * The closing quiet. Each time the review total was said with its offer on a checkout marked
 * ready, a countdown starts, in place of one still running: `SOLO_END_QUIET_MS` from the time by
 * which the lines said so far have been spoken. That time is an estimate, and where the call's
 * playback tracker reports a line as finished it counts from the report (`SoloCall.spokenBy`). A
 * countdown that is running is then set to it again, which most often brings the end nearer, and
 * never nearer than a whole quiet from the report. A report does nothing else: it starts no
 * countdown, also none that the caller cancelled, and does not end the call. On a phone call only the
 * event tracker gives such reports; with the fail-closed tracker, the default, the estimate stands.
 * On a call that reads its bill a review total that the caller cut off is said again by itself
 * (`controller/conversation.ts`, "The line at Ready that was cut off"), which starts a countdown as any
 * other does, and the quiet counts from the end of that one.
 *
 * When the countdown runs out, the time by which the lines have been spoken is looked at again, and
 * if more was said meanwhile the countdown goes on until the quiet after that is over too. While the
 * reading of the bill has something left to say (`SoloCall.readingOver`), it is looked at again every
 * `READING_HELD_MS`, so that no call ends before its caller has heard every item. Then the
 * closing words are said and the call ends, but only if nothing is left open: the call is not over,
 * no confirmation waits for its answer, no request is open, and the bill can be read and is still
 * marked ready. When one of these does not hold, or cannot be read, the call goes on. Anything that
 * the caller does cancels the countdown, and the call goes on too. Either way only the next review
 * total starts a countdown again.
 *
 * Log lines carry fixed words only.
 */

/** How long the caller has to withdraw a request before its review begins by itself. */
export const REVIEW_AFTER_MS = 5_000;
/** How long after its receipt a request waits at most, but for an offer to withdraw that waits. */
export const REVIEW_AT_LATEST_MS = 30_000;
/** How soon a review that is held back is looked at again. */
export const REVIEW_HELD_MS = 250;
/** How long after an offer to withdraw was seen to have ended a review may begin. */
export const OFFER_ANSWERED_MS = 50;
/** How soon a closing quiet that the reading of the bill holds back is looked at again. */
export const READING_HELD_MS = 250;

/** What the dialog works with, given as the call enters its solo demo. */
export interface SoloCall {
  /**
   * The conversation's view of the call's session, to read: whether a confirmation waits for its
   * answer, whether any line waits to be sent, whether speech is paused, or whether the call is
   * over. Lines are said through `say`.
   */
  readonly session: FlowSession;
  /**
   * The clock time by which the lines said to the caller so far have been spoken. It is an estimate
   * from their words. Where the call's playback tracker reports a line as finished, that line and
   * those before it are over, and the estimate of the lines after it counts from the report.
   * With the fail-closed tracker, the default on phone calls, there is no such report. A line counts
   * once it is sent, and one that the caller cuts off counts whole, but for a review total that is cut
   * off on a call that reads its bill: that is over at the cut, with all that was sent before it, as it
   * is said again. The readback of a draft is not counted, and as it is reported it can only move this
   * time on, unless it is the first utterance sent after a line whose send failed: it then stands for
   * that line, which was never heard, and all before it is over.
   */
  readonly spokenBy: () => number;
  /**
   * The same time for the scans, on a call that reads its bill: a line that the caller cuts off is
   * over at the cut, with all that was sent before it, and a key ends what was being said within half
   * a second, but for a line sent less than a second before the key. So the next item is not kept
   * waiting for words that nobody hears. Absent: `spokenBy`.
   */
  readonly heardBy?: () => number;
  /**
   * True while the caller's latest words are still being worked out: they went to the resolver, and
   * its answer has not been acted on yet. False once a later input has taken their place.
   */
  readonly workingOut: () => boolean;
  /**
   * Whether the reading of the bill has nothing left to say and no line of it is being said. The total
   * that follows a pause of the scans counts from the end of that pause (`BILL_TOTAL_PAUSE_MS`), so
   * that the next scan does not wait for a total after every item. Absent: true.
   */
  readonly readingOver?: () => boolean;
  /**
   * Queues the lines in order and ends the call when the words say so, as the conversation does with
   * the words for an announcement (`OutcomeWords`). Also from a timer. Lines given while the dialog
   * hears of a request's outcome belong to that outcome, so that 7 after them gives the request's
   * status. Nothing from the moment the dialog is stopped, inside `stop` included. Never throws:
   * words that cannot be read are logged as a failed step, and neither said nor followed by an end.
   */
  readonly say: (words: OutcomeWords) => void;
}

export interface SoloDialog {
  /**
   * The call is in its solo demo, and its first line there is queued. Called once. The bill can be
   * read and is empty: the scans begin from here.
   */
  started(call: SoloCall): void;
  /**
   * An announcement, once the lines that the outcomes dialog gives for it are queued. Every one but
   * the end of the lane. `basketReady` comes as the checkout is marked ready, and again for each 8,
   * or caller who says that they are finished, on a checkout that still is: the review total is
   * then queued, and not said yet (`reviewTotalSaid`). Called inside a delivery of the register, a
   * key or a speech turn, so it reads, says and sets timers, and takes no step through a facade.
   */
  heard(announcement: OutcomeAnnouncement): void;
  /**
   * Optional. The simulated cashier took the signal of 9: the review of the request open now has
   * begun, and none begins for it by itself. A dialog without it may give the signal once more,
   * which changes nothing.
   */
  reviewBegan?(): void;
  /**
   * The review total was just said with its offer, "Shall I read every item?", or the key that says
   * it again while no such question can be asked ("Press 7 to hear it again."), on a checkout
   * that is marked ready, its total stated. Told each time: for 8, for 7 or a repeat asked for in
   * speech, and for a copy sent again after a platform error. Not told for a review total said
   * without the offer, without a total, or on a checkout no longer marked ready, nor for the total
   * that 3 gives. Called inside the rendering of the line, once `SoloCall.spokenBy` counts it, so it
   * says nothing: it notes that the review total was said, and sets its timer.
   */
  reviewTotalSaid(): void;
  /**
   * Optional. The review total announced last had no words as it was to be said, since it had waited
   * for the answer to a question and nothing was left to say of it by then: none is to come any more.
   * It starts no countdown, and says nothing. Without it, such a review total counts as to come while
   * anything waits in the speech queue.
   */
  reviewTotalDropped?(): void;
  /**
   * Optional. The call's playback tracker reported an utterance as finished, and `SoloCall.spokenBy`
   * counts from that report by now. It sets a countdown that is running, and the wait before a
   * review or a scan, to that time again, and does nothing when none is: it is no input of the
   * caller, says nothing and ends nothing. Never told on a phone call with the fail-closed tracker, the
   * default. A dialog without it looks at the time once its timers run out.
   */
  lineFinished?(): void;
  /**
   * The caller did something: a key, also one that does nothing; a digit entry, once it is complete;
   * or a turn of speech. It comes before any of these is acted on, 8 and 9 included. Also a key, or
   * a yes or no in speech, that the consent gate took, once the gate has acted on it.
   *
   * Told too is the bare fact that the caller is active, where the conversation is given nothing
   * more (`CallFlow.callerActive`): a key that a digit entry took and that did not complete it;
   * speech that has begun and is not over, when the platform reports it; speech while speech
   * interpretation is paused, whose words are still dropped; and a key on which the consent gate
   * failed. So one utterance or one entry can be told several times. Nothing here says which input
   * it was.
   *
   * `wordsToCome` is true for the bare fact, when words may still follow, and matters to the scans
   * alone: they wait until none can be expected any more. Left out, it is false.
   */
  input(wordsToCome?: boolean): void;
  /**
   * Optional. The call took up what the caller did last, by key or in words, so it was no noise. Told
   * once the input was acted on, and also when it was told already. Only the scans go by it.
   */
  takenUp?(): void;
  /**
   * Optional. The caller is finished, by voice or with 8, before the simulated cashier has scanned
   * all, and the line that says so is queued (`SCANS_FIRST`). The rest is scanned promptly, and the
   * dialog brings the review total by itself once it is and the lines are over.
   */
  finishWanted?(): void;
  /**
   * Optional. The caller asks for a change, or a confirmation waits for its answer: a caller who was
   * finished before the last scan is not any more, and no review total comes by itself.
   */
  notFinished?(): void;
  /**
   * The call is over, or its basket is gone. The dialog stops its timers. Called once, and nothing
   * is told after it.
   */
  stop(): void;
}

export type CreateSoloDialog = (deps: DialogDeps) => SoloDialog;

const CLOSING: OutcomeWords = Object.freeze({
  lines: Object.freeze([Object.freeze({ priority: 'answer', render: () => SOLO_FINISHED })]),
  then: 'end',
});

/** A request received by the simulated cashier, whose review has not begun. */
interface Received {
  readonly requestId: RequestId;
  readonly at: number;
  /** When the caller last did something; the receipt itself until then. */
  quietSince: number;
  /** True while the last look found an offer to withdraw that waited for its answer. */
  offerWaited: boolean;
  /** True once a failure to tell whether the review may begin was logged. */
  failed: boolean;
  /** True once a signal that failed was logged. */
  signalFailed: boolean;
}

/** The solo dialog of one call. */
export const createSoloDialog: CreateSoloDialog = (deps) => {
  const { clock, scheduler, logger, facades } = deps;
  const quietMs = deps.config.timing.soloEndQuietMs;
  /** Null until the demo starts, and again once the dialog is stopped. */
  let call: SoloCall | null = null;
  /** The countdown of the closing quiet, while one runs. */
  let countdown: TimerHandle | null = null;
  /** How many review totals have been announced. */
  let announced = 0;
  /**
   * How many had been announced when one was last told as said (`reviewTotalSaid`), or the last of them
   * as never to be said (`reviewTotalDropped`).
   */
  let announcedAsSaid = 0;
  /** The request whose review is still to begin by itself. */
  let received: Received | null = null;
  /** The next look at whether that review begins, while one is set. */
  let nextLook: TimerHandle | null = null;
  /** The request whose review 9 began last. */
  let begunByKey: RequestId | null = null;

  const log = (level: 'info' | 'warn', event: string, message: string): void => {
    try {
      logger[level]({ event }, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const scans = createScans(deps, (event, message) => {
    log('warn', event, message);
  });

  const cancelCountdown = (): void => {
    const running = countdown;
    countdown = null;
    running?.cancel();
  };

  /** Whether a request is open; true when that cannot be read. */
  const requestOpen = (): boolean => {
    try {
      return facades.request.open() !== null;
    } catch {
      return true;
    }
  };

  /**
   * Whether a review total announced since there were `before` is still to be said (see the header);
   * true when the queue cannot be read.
   */
  const reviewTotalToCome = ({ session }: SoloCall, before: number): boolean => {
    if (announced <= Math.max(before, announcedAsSaid)) return false;
    try {
      return session.speech.waiting() > 0;
    } catch {
      return true;
    }
  };

  /** What the caller can do next, by whether speech is paused now; empty when a read fails. */
  const nextWords = ({ session }: SoloCall): string => {
    try {
      return session.paused() ? ASK_ANOTHER_PAUSED : ASK_ANOTHER;
    } catch {
      return '';
    }
  };

  /** The line after a resolved request, worded as it is sent (see the header). */
  const askAnother = (): OutcomeWords => {
    const before = announced;
    return {
      lines: [
        {
          priority: 'outcome',
          place: 'linked',
          render: (keyed) =>
            keyed && call !== null && !reviewTotalToCome(call, before) && !requestOpen()
              ? nextWords(call)
              : '',
        },
      ],
      then: 'stay',
    };
  };

  /** Whether nothing is left open, so that the quiet may end the call. Throws what a read throws. */
  const nothingOpen = ({ session }: SoloCall): boolean => {
    if (session.ended || session.gate.pending() !== null) return false;
    if (facades.request.open() !== null) return false;
    const view = facades.query.view();
    return view.available && view.state === 'READY';
  };

  /** How long until the quiet after everything said so far is over; nothing or less once it is. */
  const quietLeft = ({ spokenBy }: SoloCall): number => spokenBy() + quietMs - clock.now();

  /** The countdown ran out. Never throws. */
  const ranOut = (): void => {
    countdown = null;
    if (call === null) return;
    try {
      const left = quietLeft(call);
      if (left > 0) {
        countdown = scheduler.schedule(left, ranOut);
        return;
      }
      if (!nothingOpen(call)) return;
      if (call.readingOver?.() === false) {
        countdown = scheduler.schedule(READING_HELD_MS, ranOut);
        return;
      }
      log(
        'info',
        'soloQuietOver',
        'the call is ending after the quiet that follows a review total',
      );
      call.say(CLOSING);
    } catch {
      log('warn', 'soloQuietFailed', 'the solo dialog could not tell whether to end the call');
    }
  };

  /* The review that begins by itself (see the header). */

  const lookIn = (ms: number): void => {
    nextLook?.cancel();
    nextLook = scheduler.schedule(Math.max(0, ms), look);
  };

  const dropReview = (): void => {
    received = null;
    nextLook?.cancel();
    nextLook = null;
  };

  /** How long until the review may begin; nothing or less once it may. */
  const reviewLeft = ({ spokenBy }: SoloCall, { at, quietSince }: Received): number => {
    const afterQuiet = Math.max(quietSince, spokenBy()) + REVIEW_AFTER_MS;
    return Math.min(afterQuiet, at + REVIEW_AT_LATEST_MS) - clock.now();
  };

  const lookAgain = (): void => {
    if (call === null || received === null) return;
    const left = reviewLeft(call, received);
    // A wait of its own follows, so there is time enough for the line that ends an offer.
    if (left > 0) received.offerWaited = false;
    lookIn(left);
  };

  /** Whether the request is still open and undecided. Throws what a read throws. */
  const stillWaits = ({ requestId }: Received): boolean => {
    const open = facades.request.open();
    return open?.requestId === requestId && open.status === 'DELIVERED';
  };

  /** How long to hold the review back before the next look; null when nothing holds it back. */
  const heldFor = ({ session, workingOut }: SoloCall, request: Received): number | null => {
    if (session.gate.pending() !== null) {
      request.offerWaited = true;
      return REVIEW_HELD_MS;
    }
    if (clock.now() < request.at + REVIEW_AT_LATEST_MS && workingOut()) return REVIEW_HELD_MS;
    if (!request.offerWaited) return null;
    // The offer has just ended: the line that says how goes out before the review begins.
    request.offerWaited = false;
    return OFFER_ANSWERED_MS;
  };

  /**
   * A request whose signal failed may still wait for its review: it is looked at again, unless the
   * dialog was stopped or another request has taken its place meanwhile.
   */
  const lookAfterFailure = (request: Received): void => {
    if (call === null || received !== null) return;
    received = request;
    lookIn(REVIEW_AFTER_MS);
  };

  /** Gives the signal once nothing holds the review back any more. Never throws. */
  function look(): void {
    nextLook = null;
    if (call === null || received === null) return;
    try {
      const left = reviewLeft(call, received);
      if (left > 0) {
        lookIn(left);
        return;
      }
      if (call.session.ended || !stillWaits(received)) {
        dropReview();
        return;
      }
      const held = heldFor(call, received);
      if (held !== null) {
        lookIn(held);
        return;
      }
    } catch {
      if (!received.failed) {
        log(
          'warn',
          'soloReviewUnclear',
          'the solo dialog could not tell whether to begin a review',
        );
      }
      received.failed = true;
      lookIn(REVIEW_AFTER_MS);
      return;
    }
    // The request is let go before the signal, since what the simulated cashier does with it is
    // heard inside the signal, and may bring the next request.
    const request = received;
    dropReview();
    try {
      if (facades.session.soloSignal('advance').ok) {
        log('info', 'soloReviewBegan', 'the simulated cashier begins its review by itself');
      }
    } catch {
      if (!request.signalFailed) {
        log('warn', 'soloReviewFailed', 'the simulated cashier could not be asked for its review');
      }
      request.signalFailed = true;
      lookAfterFailure(request);
    }
  }

  const requestHeard = ({ requestId, status }: Request): void => {
    if (status !== 'DELIVERED') {
      if (received?.requestId === requestId) dropReview();
      return;
    }
    if (requestId === begunByKey || requestId === received?.requestId) return;
    const at = clock.now();
    received = {
      requestId,
      at,
      quietSince: at,
      offerWaited: false,
      failed: false,
      signalFailed: false,
    };
    lookIn(REVIEW_AFTER_MS);
  };

  return Object.freeze({
    started(given: SoloCall): void {
      call = given;
      scans.begin(given);
    },

    heard(announcement: OutcomeAnnouncement): void {
      if (announcement.kind === 'basketReady') {
        announced += 1;
        scans.stop();
      }
      if (announcement.kind !== 'requestStatus' || call === null) return;
      requestHeard(announcement.request);
      if (isTerminalRequestStatus(announcement.request.status)) call.say(askAnother());
    },

    reviewBegan(): void {
      dropReview();
      begunByKey = facades.request.open()?.requestId ?? null;
    },

    reviewTotalSaid(): void {
      announcedAsSaid = announced;
      cancelCountdown();
      if (call === null) return;
      countdown = scheduler.schedule(Math.max(quietMs, quietLeft(call)), ranOut);
    },

    reviewTotalDropped(): void {
      announcedAsSaid = announced;
    },

    lineFinished(): void {
      if (call === null) return;
      scans.lineFinished();
      lookAgain();
      if (countdown === null) return;
      const left = Math.max(quietMs, quietLeft(call));
      cancelCountdown();
      countdown = scheduler.schedule(left, ranOut);
    },

    input(wordsToCome = false): void {
      cancelCountdown();
      scans.input(wordsToCome);
      if (received === null) return;
      received.quietSince = clock.now();
      lookAgain();
    },

    takenUp(): void {
      scans.takenUp();
    },

    finishWanted(): void {
      scans.finishWanted();
    },

    notFinished(): void {
      scans.notFinished();
    },

    stop(): void {
      call = null;
      scans.stop();
      cancelCountdown();
      dropReview();
    },
  });
};
