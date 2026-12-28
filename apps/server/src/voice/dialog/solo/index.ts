import { isTerminalRequestStatus } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { FlowSession } from '../../session/types.js';
import type { OutcomeAnnouncement, OutcomeWords } from '../outcomes/types.js';
import type { DialogDeps } from '../types.js';
import { ASK_ANOTHER, SOLO_FINISHED } from './words.js';

/*
 * What a call says and does only in a solo demo, beside the dialogs that every call has
 * (docs/FEATURES.md, F06, "Solo mode"): what comes after a resolved request, and the quiet after the
 * review total that ends the call.
 *
 * The conversation (`controller/conversation.ts`) tells this dialog of nothing until the call is in
 * its solo demo, and never of a staffed call. The keys 8 and 9 are not its own: the conversation
 * takes them to the session facade, and what the simulated cashier then does comes as announcements.
 *
 * After a resolved request, however it closed, one line follows the request's outcome: "Ask about
 * another item, or press 8 for a review total." It belongs to that outcome, so it is sent after it
 * also while the outcome waits out its coalescing window. It names a key, so it follows the rule for
 * such lines in docs/FEATURES.md, 6.6, and docs/TRD.md, 9.2: it is not said where 8 would no longer
 * do what it says. That is decided each time the line is about to be sent. It is not said:
 * - the first time, when the keypad menu was open or a confirmation waited for its key once the
 *   closing of the request had been handled, or when the call has gone to either since, also if it
 *   has come back. An offer to withdraw the request ends as the request closes, so it does not count;
 * - when it would be said again, after the caller cut into it or after a platform error, while the
 *   call is in the keypad menu or a confirmation then;
 * - while a request is open;
 * - while a review total asked for after the line was queued is still to be said;
 * - once the dialog was stopped.
 * Nor is it said when one of these cannot be told, because a read failed. A line not said is dropped:
 * it does not come later either, also not once the menu is left. The outcome is a line of its own,
 * and none of this takes anything from it.
 *
 * Whether the review total is still to be said is told by `reviewTotalSaid` and the speech queue. One
 * that was rendered with its offer and its total, on a checkout marked ready, is told, and counts as
 * said, also if it then could not be sent. Any other is not told: one said without its offer, without
 * a total, or on a checkout no longer marked ready, and one never said, because it could not be
 * queued or worded. None of these stays in the queue, so when nothing waits there none is to come.
 * But when another line waits behind this one as it is about to be sent, such a review total still
 * counts as to come, and the outcome is said without this line. That lasts until a review total is
 * next told as said, and holds only for a line that was queued before the review total was announced.
 *
 * The closing quiet. Each time the review total was said with its repeat offer on a checkout marked
 * ready, a countdown starts, in place of one still running: `SOLO_END_QUIET_MS` from the time by
 * which the lines said so far have been spoken. That time is an estimate, and where the call's
 * playback tracker reports a line as finished it counts from the report (`SoloCall.spokenBy`). A
 * countdown that is running is then set to it again, which most often brings the end nearer, and
 * never nearer than a whole quiet from the report. A report does nothing else: it starts no
 * countdown, also none that the caller cancelled, and does not end the call. On a phone call only the
 * event tracker gives such reports; with the fail-closed tracker, the default, the estimate stands.
 *
 * When the countdown runs out, the time by which the lines have been spoken is looked at again, and
 * if more was said meanwhile the countdown goes on until the quiet after that is over too. Then the
 * closing words are said and the call ends, but only if nothing is left open: the call is not over,
 * no confirmation waits for its key, no request is open, and the bill can be read and is still
 * marked ready. When one of these does not hold, or cannot be read, the call goes on. Anything that
 * the caller does cancels the countdown, and the call goes on too. Either way only the next review
 * total starts a countdown again.
 *
 * Log lines carry fixed words only.
 */

/** What the dialog works with, given as the call enters its solo demo. */
export interface SoloCall {
  /**
   * The conversation's view of the call's session, to read: whether a confirmation waits for its
   * key, whether any line waits to be sent, or whether the call is over. Lines are said through
   * `say`.
   */
  readonly session: FlowSession;
  /**
   * The clock time by which the lines said to the caller so far have been spoken. It is an estimate
   * from their words. Where the call's playback tracker reports a line as finished, that line and
   * those before it are over, and the estimate of the lines after it counts from the report.
   * With the fail-closed tracker, the default on phone calls, there is no such report. A line counts
   * once it is sent, and one that the caller cuts off counts whole. The readback of a draft is not
   * counted, and as it is reported it can only move this time on, unless it is the first utterance
   * sent after a line whose send failed: it then stands for that line, which was never heard, and
   * all before it is over.
   */
  readonly spokenBy: () => number;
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
   * The call is in its solo demo, and its first line there is queued. Called once. The sample is not
   * on the bill yet, so the query facade gives no fact here.
   */
  started(call: SoloCall): void;
  /**
   * An announcement, once the lines that the outcomes dialog gives for it are queued. Every one but
   * the end of the lane. `basketReady` comes as the checkout is marked ready, and again for each 8
   * on a checkout that still is: the review total is then queued, and not said yet
   * (`reviewTotalSaid`). Called inside a delivery of the register or a key, so it reads and says,
   * and takes no step through a facade.
   */
  heard(announcement: OutcomeAnnouncement): void;
  /**
   * The review total was just said with its repeat offer, "Press 7 to hear it again.", on a checkout
   * that is marked ready, its total stated. Told each time: for 8, for 7 or a repeat asked for in
   * speech, and for a copy sent again after a platform error. Not told for a review total said
   * without the offer, without a total, or on a checkout no longer marked ready, nor for the total
   * that 3 gives. Called inside the rendering of the line, once `SoloCall.spokenBy` counts it, so it
   * says nothing: it notes that the review total was said, and sets its timer.
   */
  reviewTotalSaid(): void;
  /**
   * Optional. The call's playback tracker reported an utterance as finished, and `SoloCall.spokenBy`
   * counts from that report by now. It sets a countdown that is running to that time again, and does
   * nothing when none is: it is no input of the caller, says nothing and ends nothing. Never told on
   * a phone call with the fail-closed tracker, the default. A dialog without it looks at the time
   * once its countdown runs out.
   */
  lineFinished?(): void;
  /**
   * The caller did something: a key, also one that does nothing; a digit entry, once it is complete;
   * or a turn of speech. It comes before any of these is acted on, 8 and 9 included. Also a key that
   * the consent gate took, once the gate has acted on it.
   *
   * Told too is the bare fact that the caller is active, where the conversation is given nothing
   * more (`CallFlow.callerActive`): a key that a digit entry took and that did not complete it;
   * speech that has begun and is not over, when the platform reports it; speech while speech
   * interpretation is paused, whose words are still dropped; and a key on which the consent gate
   * failed. So one utterance or one entry can be told several times. Nothing here says which input
   * it was.
   */
  input(): void;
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
  /** How many had been announced when one was last told as said (`reviewTotalSaid`). */
  let announcedAsSaid = 0;

  const log = (level: 'info' | 'warn', event: string, message: string): void => {
    try {
      logger[level]({ event }, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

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
              ? ASK_ANOTHER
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

  return Object.freeze({
    started(given: SoloCall): void {
      call = given;
    },

    heard(announcement: OutcomeAnnouncement): void {
      if (announcement.kind === 'basketReady') announced += 1;
      if (announcement.kind !== 'requestStatus') return;
      if (isTerminalRequestStatus(announcement.request.status)) call?.say(askAnother());
    },

    reviewTotalSaid(): void {
      announcedAsSaid = announced;
      cancelCountdown();
      if (call === null) return;
      countdown = scheduler.schedule(Math.max(quietMs, quietLeft(call)), ranOut);
    },

    lineFinished(): void {
      if (call === null || countdown === null) return;
      const left = Math.max(quietMs, quietLeft(call));
      cancelCountdown();
      countdown = scheduler.schedule(left, ranOut);
    },

    input: cancelCountdown,

    stop(): void {
      call = null;
      cancelCountdown();
    },
  });
};
