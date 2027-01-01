import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { BasketFacts, BasketNotice, BasketView, Question } from '../../../services/facade.js';
import type { Utterance, UtteranceId } from '../types.js';
import { statedFrom } from './stated.js';
import {
  correctionDue,
  heardUpTo,
  judged,
  questionsOwed,
  settledBy,
  stillWatched,
  unsaid,
  withHeld,
  withStatement,
  withTold,
  type Statement,
} from './told.js';
import type { CreateSpokenFacts, FactsSession, SaidLine } from './types.js';

/*
 * The record of one call's spoken facts (`types.ts` is its contract). It says two things, and takes
 * no other step: it opens no confirmation, sends nothing, and names no key.
 *
 * The feed-loss notice (docs/EDGE_CASES.md, EC-FRESH-01), at the `safety` priority. Said when the
 * register's source turns stale, once until the bill can be read again or the link ends: the facade
 * may tell of the same loss more than once. A gap withholds the facts and has no notice. Nor has a
 * solo demo, whose source is always live (EC-FRESH-12).
 *
 * The correction (EC-FRESH-07). A value that turned out stale as it was said is corrected; a routine
 * change is not told here: the reading of the bill tells it, or an alert that the caller turned on
 * (docs/FEATURES.md, F03). So a fact is watched only while the line that told it may still be playing.
 * `told.ts` says which facts a line tells, and when the bill makes one false.
 *
 * A line of the reading of the bill (`dialog/reading`) is never corrected: the reading itself tells
 * what has changed since, and a correction would tell the same write twice. What such a line tells
 * counts as told all the same, so it is not corrected in an earlier line either.
 *
 * A line that was reported as finished (what `said` gives back is called) is corrected no more,
 * whatever its estimated end, and neither is any line before it: what changes from then on is no
 * value that was stale as it was said. What was found to be false before the report is corrected all
 * the same, and so is what is kept while no fact can be given (below).
 *
 * How a correction is made:
 * - What: the answers to the questions whose facts turned false, worded as they are sent. A fact
 *   that any line has told since is left out, and with none left the correction is taken back.
 * - When: a little after the last of several quick changes (`SETTLE_MS`), and not before the last
 *   correction has had the time it takes to be heard. A lane that scans on and on so gives one at a
 *   time, with the latest value, and not a growing row of old ones.
 * - Priority: `alert`, as no key and no words of the caller ask for it, and the call never talks
 *   over the caller (docs/FEATURES.md, section 6.6). The queue holds it while the caller speaks, for
 *   the quiet window after, and while an interrupted outcome waits, and sends it after everything
 *   else. An alert about the same change is ahead of it, however long that one is held, and is told
 *   here first (`waitAgain`). It is no optional alert: no alert setting is asked, and in pause mode,
 *   where the queue holds alerts, it is an `answer`, also when speech is paused while it waits. An
 *   answer does not wait for quiet, so it is then said before an interrupted outcome that waits. An
 *   alert about the same change that the pause finds waiting is said after it, once speech is on
 *   again, and tells the quantity a second time: a false amount does not wait for that. Only an
 *   alert that a confirmation had held back by then leaves out what was told (`dialog/alerts`).
 * - Not between a question and its yes: a yes after any other line than the question does not count.
 *   So at either priority the line is marked (`Utterance.corrects`), and the queue holds it while a
 *   confirmation is pending and says everything else before it, an answer as well. Once that is over
 *   it goes as it would have gone. The values said stay owed meanwhile, however long ago their lines
 *   ended, and what is put right is decided as the line is worded: nothing that any line has told
 *   since, and nothing when the bill is back to what was said (`told.ts`). A correction with nothing
 *   left to say gives no words, and the queue drops it. While it waits it is queued anew as ever: for
 *   each change, and for each line that is told here unless speech is paused. The question and its
 *   readings are not told here.
 * - Once it is sent it is not said again when the caller cuts it, which may be before it starts, as
 *   the line it corrects may be playing still: only a request's outcome is kept for that
 *   (docs/FEATURES.md, F08 and section 6.6; docs/TRD.md, section 9.2). A 7 then gives the last
 *   answer from the bill as it is by then, which in pause mode is the correction's own. So a caller
 *   who cuts it with a key for something else hears the current value when they ask for it again.
 * - The queue drops every alert still waiting as the call ends, and this one with them.
 * It has no coalescing key: under the key of the register write it would take the place of an alert,
 * or be dropped for an outcome that gives no total.
 *
 * While no fact can be given, no value is said. What may still be playing when the facts are lost is
 * kept until they return, however long that takes, and is compared then, once: the call saw nothing
 * in between, so it cannot tell when the change came, and a caller left with a false amount is worse
 * off than one told the amount again.
 *
 * How long a line may still be playing is worked out from the estimated length of each line (`time`),
 * which errs long. What this cannot see, but for a line that is reported as finished:
 * - lines that are never told here, as the gate's readback and the session's own notice: a line said
 *   after one ends later than is thought, and a change in that last part is missed;
 * - the same for an answer said for no key and no words, as the review total after Ready is, while
 *   another line was playing, and for the answer after it, when that is to words that came before it.
 *   An edit after Ready has a line with the new total, or, for a request that is applied, an outcome
 *   right after it, which gives the total if the bill still can as it is sent. A line of the reading
 *   that such an answer follows is not counted before it: the reading tells what changed since;
 * - that a line was cut, or never heard: what it told is watched to its estimated end, and a line
 *   that counts as said after it starts there, so a correction may follow a value that was not heard.
 */

/**
 * The wait after a change, in milliseconds, before its correction is queued. It is longer than the
 * speech queue's coalescing window as configured by default (750), so that an alert or an outcome
 * about the same change has mostly been said by then, and nothing is queued when it told all. One
 * still waiting then, as the caller is speaking or a longer window is configured, is ahead of the
 * correction in the queue, so no fact is said twice for that either, but for an alert that speech
 * paused meanwhile holds back (see above).
 */
const SETTLE_MS = 900;

/**
 * The longest wait from the first change that calls for a correction, in milliseconds, when more
 * changes keep coming. With it, a correction that nothing holds back is sent within two seconds. A
 * question that waits for its yes is such a thing, as the caller's own speech is.
 */
const LONGEST_WAIT_MS = 1500;

/**
 * Two answers said no further apart than this, in milliseconds, were sent in one go: the speech
 * queue sends all that is ready at once, and a real clock moves a little between two sends.
 */
const SAME_MOMENT_MS = 100;

/**
 * How long the caller's words may be worked out before they are answered, in milliseconds: the
 * language model's timeout as configured by default (docs/TRD.md, section 15). The record is not
 * told the configured one.
 */
const WORKED_OUT_MS = 3000;

/** A line that nobody asked for: when it was sent, and its estimated length in milliseconds. */
interface Unasked {
  readonly at: number;
  readonly length: number;
}

/** A correction that is queued, or about to be. */
interface Pending {
  /** When the first change that calls for it came, by the call's clock. */
  readonly since: number;
  /** Runs until the line is queued. */
  readonly timer: TimerHandle | null;
  /** The line in the speech queue, worded as it is sent, with its priority there. */
  readonly line: { readonly id: UtteranceId; readonly priority: Utterance['priority'] } | null;
}

/**
 * The answers in their order, each said once, without one that another holds whole: the total of an
 * empty bill also says that it is empty. An answer is held only from the start of a sentence to the
 * end of one, so "Coffee. Two packets …" is not found in "Filter Coffee. Two packets …". The end is
 * sure only because every answer ends with a full stop (`templates/query`).
 */
const saidOnce = (answers: readonly string[]): readonly string[] => {
  const different = [...new Set(answers)];
  const holds = (other: string, answer: string): boolean =>
    other !== answer && `. ${other} `.includes(`. ${answer} `);
  return different.filter((answer) => !different.some((other) => holds(other, answer)));
};

export const createSpokenFacts: CreateSpokenFacts = (deps) => {
  let session: FactsSession | null = null;
  let stopped = false;

  /** What the call has told and may still be saying, in the order it was said. */
  let statements: readonly Statement[] = [];
  /** How many lines were told: the place of the last one among them. */
  let lines = 0;
  /** The place of the last line that was reported as finished; zero when none was. */
  let heard = 0;
  /** True from the moment no fact can be given until one can be again. */
  let withheld = false;
  let pending: Pending | null = null;

  /** When the last answer was said, the record's own aside. */
  let lastAnswerAt = Number.NEGATIVE_INFINITY;
  /** The lines nobody asked for that an answer said now may follow, in the order they were sent. */
  let unasked: readonly Unasked[] = [];
  /** When the lines said so far have been said, as far as can be estimated. */
  let playingUntil = Number.NEGATIVE_INFINITY;
  /** When the last correction has been said, by the same estimate: no other is sent before. */
  let nextFrom = Number.NEGATIVE_INFINITY;
  /** True from the first rendering of a correction until that line is told here. */
  let correcting = false;

  let mode: BasketFacts['mode'] | null = null;
  let lossTold = false;

  /** Runs a step of the record. Nothing thrown in it reaches the caller. */
  const guarded = <T>(step: () => T, otherwise: T): T => {
    try {
      return step();
    } catch {
      try {
        deps.logger.warn({ event: 'spokenFactsFailed' }, 'the record of spoken facts failed');
      } catch {
        // A failing log line never stops the call.
      }
      return otherwise;
    }
  };

  /** Takes back the correction that has not been sent. False when it was not waiting in the queue. */
  const takeBack = (): boolean => {
    const { timer, line } = pending ?? { timer: null, line: null };
    pending = null;
    timer?.cancel();
    return line !== null && session?.speech.cancel(line.id) === true;
  };

  /**
   * Looks at what was told against the bill, and says whether a correction is owed, or waits for a
   * confirmation; one that is no longer owed and does not wait is taken back. Only what may still be
   * playing is looked at, what is already owed a correction, and, the first time the facts are back,
   * what was kept for them.
   */
  const look = (view: BasketFacts): boolean => {
    const now = deps.clock.now();
    const kept = withheld ? statements : stillWatched(statements, now);
    withheld = false;
    // A lower revision is another basket's, which says nothing about what was told of this one.
    const sameBasket = kept.every(({ revision }) => revision <= view.revision);
    statements = sameBasket ? heardUpTo(stillWatched(judged(kept, view), now), heard) : [];
    const due = correctionDue(statements);
    if (!due) takeBack();
    return due;
  };

  /**
   * One correction. Which questions it answers is settled as it is first sent; said again, by 7 or
   * after a platform error, it answers the same ones from the bill as it is then. When a confirmation
   * holds it back, which it can also do once the line has its words, nobody heard it: then that is
   * open until it is worded anew, and `waits` is told that the line is still in the queue.
   */
  const correction = (priority: Utterance['priority'], waits: () => void): Utterance => {
    let questions: readonly Question[] | null = null;
    let stated: readonly Question[] = [];
    /** What the last wording put right, and the place of this line among those that were told. */
    let corrected: readonly Statement[] = [];
    let nth = 0;
    const render = (): string => {
      stated = [];
      // The read may deliver a notice, so it comes before anything here is settled.
      const view = deps.view();
      const first = questions === null;
      if (questions === null) {
        // This line has left the queue, and one that the read arranged would say the same.
        takeBack();
        if (!view.available) return '';
        look(view);
        questions = questionsOwed(statements, view);
        ({ corrected, left: statements } = settledBy(statements));
      }
      const answers = questions.map((question) => deps.words.answer(view, question));
      const words = saidOnce(answers).join(' ');
      stated = statedFrom(view, ...questions);
      correcting = first && words.length > 0;
      nth = lines + 1;
      return words;
    };
    const heldBack = (): void => {
      if (stopped) return;
      if (questions === null) statements = withHeld(statements);
      else {
        questions = null;
        statements = unsaid(statements, corrected, nth);
      }
      waits();
    };
    return {
      priority,
      corrects: true,
      render: () => guarded(render, ''),
      states: () => stated,
      heldBack: () => {
        guarded(heldBack, undefined);
      },
    };
  };

  const queueCorrection = (since: number): void => {
    pending = null;
    if (stopped || session === null || session.ended) return;
    const priority = session.paused() ? 'answer' : 'alert';
    let line: Pending['line'] = null;
    // Never with a coalescing key (see the header).
    const id = session.speech.say(
      correction(priority, () => {
        pending ??= { since, timer: null, line };
      }),
    );
    line = { id, priority };
    pending = { since, timer: null, line };
  };

  /**
   * Arranges the correction, or puts off the one arranged, as a change calls for it. One that waits
   * in the queue already is queued anew, for an alert about the new change goes in the queue first.
   */
  const arrange = (): void => {
    const now = deps.clock.now();
    const since = pending?.since ?? now;
    takeBack();
    const settled = Math.min(now + SETTLE_MS, since + LONGEST_WAIT_MS);
    const timer = deps.scheduler.schedule(Math.max(settled, nextFrom, now) - now, () => {
      guarded(() => {
        queueCorrection(since);
      }, undefined);
    });
    pending = { since, timer, line: null };
  };

  /**
   * Another line was said while the correction waits in the queue: it is queued anew, at the
   * priority for speech paused or not as it is now, and behind every alert queued since. The pause
   * message is such a line, so a correction held as an alert is sent right after it. One waiting as
   * an answer in pause mode stays where it is. One that is no longer in the queue, which drops
   * alerts as the call ends, is let go.
   */
  const waitAgain = (): void => {
    if (pending === null || pending.line === null || session === null) return;
    if (pending.line.priority === 'answer' && session.paused()) return;
    const { since } = pending;
    if (takeBack()) queueCorrection(since);
  };

  /**
   * Says the feed-loss notice, when this view is the first to tell of a loss. It is never taken back
   * once queued, also when the facts return first: the notice it may have replaced is gone.
   */
  const tellLoss = (view: BasketView, { speech }: FactsSession): void => {
    if (view.available || view.reason === 'notLinked') lossTold = false;
    else if (view.reason === 'stale' && !lossTold && mode !== 'solo') {
      speech.say(
        { priority: 'safety', render: () => deps.words.feedLoss() },
        { replaces: 'feedLoss' },
      );
      lossTold = true;
    }
  };

  /** No fact can be given: what may be playing now is kept, and nothing is said of it. */
  const withhold = (): void => {
    if (!withheld) statements = stillWatched(statements, deps.clock.now());
    withheld = true;
    takeBack();
  };

  /** The link has ended: what was told was of another bill. */
  const forget = (): void => {
    statements = [];
    withheld = false;
    mode = null;
    takeBack();
  };

  /** What a notice means for what was told. With nothing told, a register event is not looked at. */
  const compare = (notice: BasketNotice): void => {
    if (notice.kind === 'applied' && statements.length === 0) return;
    const view = notice.kind === 'availability' ? notice.view : deps.view();
    if (view.available) {
      ({ mode } = view);
      if (look(view)) arrange();
    } else if (view.reason === 'notLinked') forget();
    else withhold();
  };

  /**
   * Works out until when a line may be playing. An answer is what the call says to a key or to words
   * of the caller, and these cut what was playing as they came. So it starts as it is sent, or after
   * the lines nobody asked for that may have been sent since those words: an outcome, an alert, a
   * safety line and the record's own correction, at whichever priority. Those count from when they
   * were sent, so that a long line cut before them does not count again. An answer sent in one go
   * with another starts after that one, and a line nobody asked for after all that is still playing.
   */
  const time = ({ priority, words, at }: SaidLine): void => {
    const own = correcting;
    correcting = false;
    const length = deps.speakingMs(words);
    const asked = priority === 'answer' && !own;
    const followsAll = !asked || at - lastAnswerAt <= SAME_MOMENT_MS;
    unasked = unasked.filter((line) => at - line.at <= WORKED_OUT_MS);
    const ahead = followsAll
      ? playingUntil
      : unasked.reduce(
          (end, line) => Math.max(end, line.at) + line.length,
          Number.NEGATIVE_INFINITY,
        );
    const start = Math.max(ahead, at);
    if (asked) lastAnswerAt = at;
    // The caller's words cut the reading off, and none of it is sent while they are worked out.
    else if (priority !== 'reading') unasked = [...unasked, { at, length }];
    playingUntil = start + length;
    if (own) nextFrom = playingUntil;
    else if (start < nextFrom) {
      // The last correction was cut: the next one waits no longer for its end.
      nextFrom = start;
      if (pending !== null && pending.line === null) arrange();
    }
  };

  /** Notes what a line tells, and that what it tells needs no correction any more. */
  const note = (line: SaidLine): void => {
    // The view is read for what the line stated, and until it is known whether the call is a demo.
    if (line.states.length === 0 && mode !== null) return;
    const view = line.view();
    if (!view.available) return;
    ({ mode } = view);
    for (const question of line.states) {
      statements =
        line.priority === 'reading'
          ? withTold(statements, view, question, lines)
          : withStatement(statements, view, question, { nth: lines, until: playingUntil });
    }
    if (look(view) && pending === null) arrange();
  };

  const hear = (line: SaidLine): (() => void) => {
    lines += 1;
    const nth = lines;
    time(line);
    note(line);
    waitAgain();
    return () => {
      if (stopped) return;
      heard = Math.max(heard, nth);
      // What is kept for the facts to return is compared with them first, once (`look`).
      if (!withheld) statements = heardUpTo(statements, heard);
    };
  };

  return Object.freeze({
    noticed: (notice: BasketNotice, target: FactsSession) => {
      if (stopped) return;
      session = target;
      // Each by itself, so a fault in one never costs the caller the other.
      guarded(() => {
        if (notice.kind === 'availability') tellLoss(notice.view, target);
      }, undefined);
      guarded(() => {
        compare(notice);
      }, undefined);
    },
    said: (line: SaidLine) => (stopped ? undefined : guarded(() => hear(line), undefined)),
    stop: () => {
      guarded(() => {
        stopped = true;
        statements = [];
        pending?.timer?.cancel();
        pending = null;
      }, undefined);
    },
  });
};
