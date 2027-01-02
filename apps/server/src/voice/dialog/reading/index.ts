import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { BasketFacts, BasketNotice, BasketView, Question } from '../../../services/facade.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import {
  SPEAKING_AT_MOST_MS,
  type FlowSession,
  type LinesCutBy,
  type SpeechPriority,
  type UtteranceId,
} from '../../session/types.js';
import { NO_ITEMS } from '../../templates/query/bill.js';
import { BILL_UNAVAILABLE } from '../../templates/query/index.js';
import { LISTED_AT_ONCE } from '../../templates/query/words.js';
import {
  READING_ITEMS,
  READING_NOTHING,
  READING_TOTALS,
  readingWords,
} from '../../templates/reading/index.js';
import { SHALL_I_GO_ON } from '../controller/open-answers.js';
import { holdOf, type CallNow } from './holds.js';
import {
  NOTHING_TOLD,
  TELLS_NOTHING,
  doubting,
  itemsOnBill,
  keyOf,
  leftToTell,
  naming,
  offersLeft,
  placeToGoOn,
  tellingBill,
  tellingStated,
  totalLeft,
  wasTold,
  type Telling,
  type Told,
} from './ledger.js';
import { jobAgain, leftJob, wordsOf, type Job, type Worded } from './lines.js';
import type {
  CallerSign,
  CreateReadingDialog,
  ReadingCall,
  ReadingDialog,
  ReadingLevel,
  ReadingLine,
  ReadingPlace,
} from './types.js';

export { SPEAKING_AT_MOST_MS };
export {
  READING_LEVELS,
  type CallerSign,
  type CreateReadingDialog,
  type ReadingCall,
  type ReadingDialog,
  type ReadingLevel,
  type ReadingLine,
  type ReadingOptions,
  type ReadingPlace,
} from './types.js';

/*
 * The reading of the bill (the contract is in `types.ts`).
 *
 * What is said, in this order (`nextJob`):
 * - the opening: what is on the bill as the call gets it, three items in a line, in the words of the
 *   whole bill read out. After six items the line asks whether to go on, once, when more are left and
 *   a yes would be taken up. With nothing on the bill, that nothing is scanned yet;
 * - what differs from what was told (`ledger.ts`), up to four items in one sentence;
 * - the total with the offers not told yet, once nothing else is left and nothing was written to the
 *   bill for `BILL_TOTAL_PAUSE_MS`. The pause counts from the end of the last line of the reading
 *   when that is later, so that a long line does not bring the total between two scans. Right after
 *   the opening it counts from the last write alone. Not when the total is the one last told and no
 *   offer is new;
 * - right after a total, once in a call, what the reading was built with to say then. It invites the
 *   caller to say something about the bill, so it is left for a later total while a word of theirs
 *   would not be taken up, as while speech is paused, while the bill is empty, and while the basket is
 *   marked ready, when nothing more is scanned. An item that came meanwhile goes before it, and so
 *   does what the caller says or presses: it then follows the next total. Whoever has set how much is
 *   read does not get it. A repeat asked for after it gets the total before it again, and not this
 *   line.
 *
 * Asked what the caller was not told yet (`sayWhatIsLeft`), it answers from what they really heard
 * (`known`), at every level: the changes, up to four in the answer, with the total after the last. Any
 * others follow as lines of the reading, one at a time and under the same holds, until the total
 * (`catchingUp`). A part that was cut off, the last one included, is said again in the same way, until
 * the caller says "stop" or sets how much is read. Of the last one only what no other line has told
 * since, as an answer that reads the whole bill does. What the caller declined counts as told for what
 * is read by itself (`told`), and is still part of such an answer.
 *
 * When the call is about to end with something left that it would have read by itself, the conversation
 * says that in lines of its own (`untold`), as no line of the reading is sent any more then.
 *
 * "Shall I go on?" in the opening. A yes goes on at the first item that was not told yet
 * (`placeToGoOn`). An item that was told and has changed since is told as a change, once, by the
 * reading itself, and nothing that was told is read out again.
 *
 * One line at a time. A line is queued only when every line before it is over and nothing holds the
 * reading (`holds.ts`), and it is worded as it is sent, from the bill as it is then. So it always fits
 * the bill, and whatever else the call has to say waits behind one short line at most. A line that
 * waits in the queue when something begins to hold the reading is taken back.
 *
 * When a line is over: when the playback tracker reports its end, and where it reports none, as on a
 * call with the tracker that never does, when the time that its words take has passed by the
 * estimate. Every utterance the call sends is followed for that, the lines of the consent gate
 * included. A key ends a line sooner: it cuts off whatever is being said, and the platform reports
 * that a few milliseconds after it. So a line that no such report has named `OVER_AFTER_KEY_MS` after
 * the key was over by then, however long the estimate has it last. That is not said of a line sent
 * less than `ON_ITS_WAY_MS` before the key, which the platform may not have had yet. Only once a line
 * is over does what it told count as told. A line that was cut off or refused, or that the socket
 * failed for, has told nothing, and what it held is said again. Of one that was cut off the shopper
 * may have heard all that matters, so what it held is said also when the bill is back to what was
 * told before that line (`doubting`). That holds for the lines of the reading and for every other
 * line that states a fact of the bill: an answer, the outcome of a request, a correction. The question
 * of a request about a line tells no more than that its item is on the bill. The question of any other
 * request, to add an item or to raise a topic alone, tells nothing of the bill.
 *
 * After the caller, the reading waits for the quiet window (`ALERT_QUIET_MS`) from the last sign of
 * them and from the end of what the call said to them. While the platform says that the caller is
 * speaking (`InputModes.callerSpeaking`) it waits until it says that this is over, and no longer than
 * `SPEAKING_AT_MOST_MS` after the last sign, since that word can be lost. A question that the call
 * ended a line with is waited on for `QUESTION_WAIT_MS` after its end, or until the caller says or
 * presses something: a shopper who says nothing still has to hear the bill. A question of the consent
 * gate is waited on for as long as it is pending. While speech is paused only a key is a sign of the
 * caller.
 *
 * A line that is not of the reading, but waits for the same quiet, is the line at Ready that was cut off
 * (`sayFirst`). It is the conversation's, which queues and words it; the reading only says when, and
 * waits for it with its own. It does not wait for the answer to a question that was cut off: that is
 * its own question, which nobody heard to its end.
 *
 * Noise. After `CUTS_IN_A_ROW` lines in a row that were cut off, refused or lost, with no words and no
 * key of the caller, what is left is said in one sentence at a time, and each try waits for
 * `QUIET_AFTER_CUTS_MS` of quiet. Nothing is given up, and nothing is tried in a quick loop.
 *
 * What it learns by looking. The conversation tells it of everything that it can hold on
 * (`types.ts`). It looks again after each, in a timer step of its own, so that it never speaks
 * between the parts of a step: a register write reaches this module before the outcome of the request
 * that it settled is queued. While something is left to say and it waits for an event, it also looks
 * every `LOOK_AGAIN_MS`, so that an end nobody told it of never leaves the shopper without the bill.
 * With nothing left to say it has no timer.
 *
 * Logs hold fixed words only: the kind of line, and the level.
 */

/** The items in one line of the opening. */
export const OPENING_AT_ONCE = 3;
/** The items in one sentence of what is left to tell. */
export const TOLD_AT_ONCE = 4;
/** The items of the opening after which it asks whether to go on. */
export const BEFORE_ASKING = LISTED_AT_ONCE;
/** How long after its end a question to the caller holds the reading, in milliseconds. */
export const QUESTION_WAIT_MS = 8_000;
/** After this many lines in a row that were cut off without a word, the reading slows down. */
export const CUTS_IN_A_ROW = 3;
/** The quiet that is waited for then before each try, in milliseconds. */
export const QUIET_AFTER_CUTS_MS = 5_000;
/** How long after the end of a line "stop" is still said to that line, in milliseconds. */
export const STOP_WITHIN_MS = 5_000;
/** How often the reading looks whether something that holds it is over, in milliseconds. */
export const LOOK_AGAIN_MS = 250;
/**
 * How long after a key what was being said is over at the latest, in milliseconds. It leaves room
 * for a report that the key cut it off, which has to come first (`session/call/key-cut.ts`).
 */
export const OVER_AFTER_KEY_MS = 500;
/** How shortly before a key a line may have been sent and not be with the platform yet. */
export const ON_ITS_WAY_MS = 1_000;

const LEVEL_WORDS: Readonly<Record<ReadingLevel, string>> = Object.freeze({
  items: READING_ITEMS,
  totals: READING_TOTALS,
  nothing: READING_NOTHING,
});

const NO_VIEW: BasketView = Object.freeze({ available: false, reason: 'gap' });

const NEVER = Number.NEGATIVE_INFINITY;

/** A line of the reading, and the clock time from which it is to be said. */
interface Due {
  readonly job: Job;
  readonly at: number;
}

/** A line that was rendered to words, in the step in which the socket takes it. */
interface Rendered {
  readonly words: string;
  readonly priority: SpeechPriority;
  /** What a line of the reading says; null for every other line. */
  readonly job: Job | null;
  readonly telling: Telling;
  readonly asks: boolean;
}

/** An utterance that the socket has taken and that is not known to be over. */
interface Flight extends ReadingPlace {
  readonly job: Job | null;
  /** The reading said it by itself, and not because the caller asked for it again. */
  readonly byItself: boolean;
  readonly takes: number;
  readonly sentAt: number;
  telling: Telling;
  /** It ends with a question to which the caller has not said or pressed anything yet. */
  asks: boolean;
  /** It is the last part of what the caller asked to hear (`catchingUp`), and they still want it. */
  endsAnswer: boolean;
  /** When it is over by the estimate, behind the lines before it. */
  endsAt: number;
}

/** The line of the reading that waits in the queue. */
interface Queued {
  id: UtteranceId | null;
  /** It was queued as a question (`Utterance.asksBack`), so it may end with one. */
  readonly asks: boolean;
  /** The queue has asked for its words and got them. */
  worded: boolean;
}

/** The events that write to the lines of the bill. */
const WRITES: ReadonlySet<string> = new Set(['lineChanged', 'sampleLoaded']);

/** Every question that the call asks ends its line. */
const isQuestion = (words: string): boolean => words.trimEnd().endsWith('?');

export const createReadingDialog: CreateReadingDialog = (deps, options = {}): ReadingDialog => {
  const { facades, clock, scheduler, logger, config } = deps;
  const { alertQuietMs: quietMs, billTotalPauseMs: pauseMs } = config.timing;
  const afterTotalWords = options.afterFirstTotal ?? '';

  let level: ReadingLevel = 'items';
  const levelListeners: ((level: ReadingLevel) => void)[] = [];
  /** The call that is read to, from `start` until `stop`. */
  let call: ReadingCall | null = null;

  /** What need not be read by itself any more: what the shopper heard, and what they declined. */
  let told: Told = NOTHING_TOLD;
  /** What the shopper heard. */
  let known: Told = NOTHING_TOLD;
  /** The shopper asked for what they were not told yet, and a part of it is still to be said. */
  let catchingUp = false;
  /** That part is the last one, which was cut off: it is not said again once other lines told it. */
  let endCutOff = false;
  /** The last line of the reading that the socket took, and what it told. */
  let lastOwn: { readonly job: Job; readonly telling: Telling } | null = null;
  /** The last line with the total, for a repeat after the line that follows the first one. */
  let lastTotal: Job = { kind: 'total', offers: [] };
  /** The utterances that were sent and are not known to be over, oldest first. */
  let flights: Flight[] = [];
  /** When the last utterance that is over ended, and which it was. */
  let overAt: number | null = null;
  let lastOver: Flight | null = null;

  /** The words that a line of the reading was given just now, until `said` is told of them. */
  let given: Rendered | null = null;
  /** The line that was rendered last, until `sent` is told that the socket took it. */
  let rendered: Rendered | null = null;
  let queued: Queued | null = null;

  /**
   * The opening, from `start` until a line after it was heard: the items that were on the bill as it
   * was first seen, null until then, and whether it has asked whether to go on.
   */
  let opening: { items: ReadonlySet<string> | null; asked: boolean } | null = null;
  /** True while a yes goes on with the bill (`ReadingCall.goOnFrom`). */
  let goingOn = false;
  let afterTotal: 'waits' | 'due' | 'done' = afterTotalWords === '' ? 'done' : 'waits';

  /** When a line of the bill was last written, and when the last line of the reading ended. */
  let writtenAt = NEVER;
  let readAt = NEVER;
  /** The last sign of the caller; null once the reading has gone on after it. */
  let callerAt: number | null = null;
  let keyAt = NEVER;
  let cutAt = NEVER;
  /** How many lines of the reading in a row were cut off or refused without a word of the caller. */
  let cuts = 0;
  let questionUntil: number | null = null;
  /** The same wait, when it is for a question that the caller's voice cut off. */
  let askedOver: number | null = null;
  /** Says a line of the call that goes before anything of the reading (`sayFirst`). */
  let goesFirst: (() => void) | null = null;

  let timer: TimerHandle | null = null;
  let wakesAt = Number.POSITIVE_INFINITY;

  /** What each line of the reading says, by its render function, for `again`. */
  const jobs = new WeakMap<() => string, Job>();

  /* Failures and logs: fixed words only. */

  const log = (fields: Readonly<Record<string, string>>, message: string): void => {
    try {
      logger.info(fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  /** Runs a step; one that throws is logged and passed by, and gives what stands in for it. */
  const guarded = <Given>(step: string, work: () => Given, otherwise: Given): Given => {
    try {
      return work();
    } catch {
      try {
        logger.warn({ event: 'readingFailed', step }, 'the reading of the bill failed at a step');
      } catch {
        // A failing log line never stops the call.
      }
      return otherwise;
    }
  };

  const attempt = (step: string, work: () => void): void => {
    guarded(step, work, undefined);
  };

  const viewNow = (): BasketView => guarded('view', () => facades.query.view(), NO_VIEW);

  /** Whether the caller would be taken at their word now. */
  const mayAsk = (): boolean => guarded('mayAsk', () => call?.mayAsk() === true, false);

  /* ---------------------------------------------------------------------------------------- *
   * What was said
   * ---------------------------------------------------------------------------------------- */

  /**
   * What a line tells that the flow did not word: with a draft pending, it is the gate's question. It
   * tells that an item is on the bill only when the draft is about a line of the bill. The item of an
   * addition is not on the bill, and a topic alone names none: whoever hears such a question and does
   * not send it has nothing to be told of that item afterwards, and never that it is off the bill.
   */
  const tellingOfGate = (): Telling => {
    if (call === null || !confirmationPending(call)) return TELLS_NOTHING;
    const draft = facades.draft.current();
    return draft !== null && 'line' in draft ? naming(draft.line.item) : TELLS_NOTHING;
  };

  /** What was told once this line has been heard too. */
  const toldAfter = (so: Told, { telling }: Flight): Told =>
    guarded('telling', () => telling(so), so);

  /** What was told once every line that was sent has been heard. */
  const toldSoFar = (from = told): Told => flights.reduce(toldAfter, from);

  /** A line was heard to its end, at this time. */
  const heard = (line: Flight, at: number): void => {
    told = toldAfter(told, line);
    known = toldAfter(known, line);
    overAt = at;
    lastOver = line;
    if (line.asks) questionUntil = at + QUESTION_WAIT_MS;
    // Whoever hears that the bill is empty has nothing more to hear of what they missed.
    if (endCutOff && line.words.startsWith(NO_ITEMS)) askedNoMore();
    if (line.job === null) return;
    readAt = at;
    cuts = 0;
    const { kind } = line.job;
    if (kind !== 'opening') opening = null;
    if (kind === 'total' && afterTotal === 'waits' && mayAsk()) afterTotal = 'due';
  };

  /** Every line whose time has passed by the estimate is over. */
  const settle = (now: number): void => {
    for (let [first] = flights; first !== undefined && first.endsAt <= now; [first] = flights) {
      flights.shift();
      heard(first, first.endsAt);
    }
  };

  /** Lets go of lines that were cut off. What they told is in doubt, from their place on. */
  const takeOut = (gone: readonly Flight[]): void => {
    const left: Flight[] = [];
    for (const line of flights) {
      if (!gone.includes(line)) {
        left.push(line);
        continue;
      }
      const doubt = doubting(line.telling);
      const before = left.at(-1);
      if (before === undefined) {
        told = guarded('doubt', () => doubt(told), told);
        known = guarded('doubt', () => doubt(known), known);
      } else {
        const { telling } = before;
        before.telling = (so) => doubt(telling(so));
      }
    }
    flights = left;
  };

  /** What the caller asked to hear is not said any further, nor again when its end is cut off. */
  const askedNoMore = (): void => {
    catchingUp = false;
    endCutOff = false;
    for (const line of flights) line.endsAnswer = false;
  };

  /**
   * The caller wants no more now: this counts as told beside everything that was sent. Of a line that
   * is still being said nobody knows how much was heard.
   */
  const decline = (rest: Telling): void => {
    const sent = toldSoFar();
    known = flights.reduce(
      (so, { telling }) => guarded('doubt', () => doubting(telling)(so), so),
      known,
    );
    told = rest(sent);
    for (const line of flights) line.telling = TELLS_NOTHING;
    askedNoMore();
  };

  /** The lines from this place on are said from this time on, behind those before it. */
  const restack = (from: number, place = 0): void => {
    let at = Math.max(from, flights[place - 1]?.endsAt ?? from);
    for (const line of flights.slice(place)) {
      at += line.takes;
      line.endsAt = at;
    }
  };

  /** A key came: what was being said is over soon, and a line sent since follows it. */
  const endByKey = (now: number): void => {
    let before = NEVER;
    for (const line of flights) {
      const latest =
        line.sentAt > now - ON_ITS_WAY_MS
          ? Math.max(before, line.sentAt) + line.takes
          : now + OVER_AFTER_KEY_MS;
      line.endsAt = Math.min(line.endsAt, latest);
      before = line.endsAt;
    }
  };

  /** When every line that was sent is over; null when none was. */
  const silentFrom = (): number | null => flights.at(-1)?.endsAt ?? overAt;

  /** Tells the call where a yes goes on with the bill, as that place moves. */
  const tellPlace = (): void => {
    if (!goingOn || call === null) return;
    const view = viewNow();
    if (!view.available) return;
    const place = placeToGoOn(view, toldSoFar());
    if (place === null) goingOn = false;
    call.goOnFrom(place);
  };

  /* ---------------------------------------------------------------------------------------- *
   * What is to be said next
   * ---------------------------------------------------------------------------------------- */

  const noisy = (): boolean => cuts >= CUTS_IN_A_ROW;

  const readsNothing = (): boolean => level === 'nothing' && !catchingUp;

  /** The next line of the opening; null once all of it was told. */
  const openingJob = (view: BasketFacts, so: Told): Job | null => {
    if (opening === null) return null;
    const lines = itemsOnBill(view);
    opening.items ??= new Set(lines.map(({ item }) => keyOf(item)));
    if (lines.length === 0) {
      return so.items.size === 0 && so.total === null ? { kind: 'empty' } : null;
    }
    const { items, asked } = opening;
    const rest = lines.filter(({ item }) => items.has(keyOf(item)) && !wasTold(so, keyOf(item)));
    if (rest.length === 0) return null;
    const now = rest.slice(0, OPENING_AT_ONCE);
    const before = [...items].filter((key) => wasTold(so, key)).length;
    const asks =
      !asked && before + now.length >= BEFORE_ASKING && rest.length > now.length && mayAsk();
    return { kind: 'opening', lines: now, asks };
  };

  const totalDue = (view: BasketFacts, so: Told): Due | null => {
    const offers = level === 'items' ? offersLeft(view, so) : [];
    if (!totalLeft(view, so) && offers.length === 0) return null;
    const from = opening === null ? Math.max(writtenAt, readAt) : writtenAt;
    return { job: { kind: 'total', offers }, at: from + pauseMs };
  };

  /**
   * What is still to be said of what the caller asked to hear. Once its end was cut off, only what no
   * other line has told since; null when that is nothing.
   */
  const askedJob = (view: BasketFacts): Job | null => {
    const so = toldSoFar(known);
    const job = leftJob(view, so, TOLD_AT_ONCE);
    if (!endCutOff || job.more || job.offers.length > 0 || totalLeft(view, so)) return job;
    return job.changes.length === 0 ? null : { kind: 'items', changes: job.changes };
  };

  /** What is left to say of this bill, and from when; null when nothing is. */
  const nextJob = (view: BasketFacts, now: number): Due | null => {
    if (view.state === 'CLOSED') return null;
    if (catchingUp) {
      const job = askedJob(view);
      if (job !== null) return { job, at: now };
      askedNoMore();
    }
    if (readsNothing()) return null;
    const so = toldSoFar();
    if (afterTotal === 'due') {
      const fits = itemsOnBill(view).length > 0 && view.state !== 'READY';
      const nothingLeft = leftToTell(view, so).length === 0;
      if (fits && nothingLeft && mayAsk()) return { job: { kind: 'afterTotal' }, at: now };
      afterTotal = 'waits';
    }
    if (level === 'items') {
      const first = noisy() ? null : openingJob(view, so);
      if (first !== null) return { job: first, at: now };
      const changes = leftToTell(view, so).slice(0, TOLD_AT_ONCE);
      if (changes.length > 0) return { job: { kind: 'items', changes }, at: now };
    }
    return totalDue(view, so);
  };

  /* ---------------------------------------------------------------------------------------- *
   * What holds it
   * ---------------------------------------------------------------------------------------- */

  /** Whether a confirmation is pending, or cannot be told not to be. */
  const confirmationPending = ({ session }: ReadingCall): boolean => {
    try {
      return session.gate.pending() !== null;
    } catch {
      return true;
    }
  };

  const somethingAhead = ({ session: { speech } }: ReadingCall): boolean =>
    speech.aheadOfReading?.() ?? speech.waiting() > (queued === null ? 0 : 1);

  /**
   * When the quiet window is over that the caller, or a line that was cut off, began, or when a caller
   * who is speaking now is taken to be done at the latest.
   */
  const quietFrom = ({ session }: ReadingCall): number => {
    const caller = callerAt === null ? NEVER : Math.max(callerAt, silentFrom() ?? NEVER);
    const quiet = Math.max(caller, cutAt) + (noisy() ? QUIET_AFTER_CUTS_MS : quietMs);
    const speaks = !session.paused() && session.input.callerSpeaking?.() === true;
    return callerAt !== null && speaks ? Math.max(quiet, callerAt + SPEAKING_AT_MOST_MS) : quiet;
  };

  const callNow = (target: ReadingCall, view: BasketView, now: number): CallNow => ({
    now,
    ended: target.session.ended,
    billKnown: view.available,
    confirmation: confirmationPending(target),
    menu: target.menuOpen(),
    workingOut: target.workingOut(),
    ahead: somethingAhead(target),
    questionUntil,
    quietFrom: quietFrom(target),
    silentFrom: silentFrom(),
  });

  /* ---------------------------------------------------------------------------------------- *
   * The line in the queue, and when to look
   * ---------------------------------------------------------------------------------------- */

  const wakeAt = (at: number): void => {
    if (call === null || (timer !== null && wakesAt <= at)) return;
    timer?.cancel();
    wakesAt = at;
    timer = scheduler.schedule(Math.max(0, at - clock.now()), () => {
      timer = null;
      wakesAt = Number.POSITIVE_INFINITY;
      const looked = guarded(
        'look',
        () => {
          look();
          return true;
        },
        false,
      );
      if (!looked) wakeAt(clock.now() + QUIET_AFTER_CUTS_MS);
    });
  };

  const soon = (): void => {
    wakeAt(clock.now());
  };

  /** Takes back the line that waits in the queue. False when the queue does not have it any more. */
  const takeBack = (): boolean => {
    const line = queued;
    queued = null;
    return line?.id != null && call?.session.speech.cancel(line.id) === true;
  };

  /** Notes the words that a line of the reading is given, for `said`, which follows in this step. */
  const give = (words: Worded, job: Job, priority: SpeechPriority, asks: boolean): Worded => {
    const text = asks ? `${words.text} ${SHALL_I_GO_ON}` : words.text;
    given = { words: text, priority, job, telling: words.telling, asks };
    return { ...words, text };
  };

  const wording = (target: ReadingCall, view: BasketFacts, job: Job): Worded =>
    wordsOf(view, job, { mayOffer: target.mayOffer(), afterTotal: afterTotalWords });

  /** The words of the line in the queue, as it is sent: what is to be said now, or none. */
  const wordNow = (line: Queued, render: () => string): Worded | null => {
    given = null;
    rendered = null;
    const target = call;
    if (target === null || queued !== line) return null;
    const now = clock.now();
    settle(now);
    const view = viewNow();
    // Reading the bill can bring a notice, which takes the line back.
    if (!view.available || queued !== line) return null;
    // Whatever goes before a line of the reading has been sent by now, or is held itself.
    if (holdOf({ ...callNow(target, view, now), ahead: false }) !== null) return null;
    const due = nextJob(view, now);
    if (due === null || due.at > now) return null;
    const { job } = due;
    const words = wording(target, view, job);
    if (words.text === '') {
      // Facts that no words can be made of are not tried for ever.
      told = words.telling(told);
      known = words.telling(known);
      return null;
    }
    jobs.set(render, job);
    line.worded = true;
    return give(words, job, 'reading', job.kind === 'opening' && job.asks && line.asks);
  };

  const queueLine = (target: ReadingCall, job: Job): void => {
    const asks = job.kind === 'opening' && job.asks;
    const line: Queued = { id: null, asks, worded: false };
    let states: readonly Question[] = [];
    const render = (): string => {
      const words = guarded('word', () => wordNow(line, render), null);
      states = words?.states ?? [];
      if (words !== null) return words.text;
      // The queue drops a line without words. What is left is looked at afresh, and not at once: what
      // kept the words back may be seen only from here.
      if (queued === line) queued = null;
      wakeAt(clock.now() + LOOK_AGAIN_MS);
      return '';
    };
    queued = line;
    line.id = target.session.speech.say({
      priority: 'reading',
      render,
      states: () => states,
      ...(asks ? { asksBack: true } : {}),
    });
  };

  /** Looks what is to be said and whether it may be now, and when to look again. */
  function look(): void {
    const target = call;
    if (target === null) return;
    const now = clock.now();
    settle(now);
    // A line that has its words and was not sent is held by the queue. When the queue does not have
    // it, it was lost on its way to the socket, which is no better than a line that was cut off.
    if (queued?.worded === true && !takeBack()) {
      cutAt = now;
      cuts += 1;
    }
    const view = viewNow();
    if (!view.available) {
      takeBack();
      // A gap is closed by whoever reads the bill; everything else comes with a notice.
      const waits = goesFirst !== null || !readsNothing();
      if (view.reason === 'gap' && waits) wakeAt(now + LOOK_AGAIN_MS);
      return;
    }
    if (goesFirst !== null) {
      // The queue puts that line where it belongs among those that wait there, and the reading after it.
      const until = questionUntil === askedOver ? null : questionUntil;
      const hold = holdOf({ ...callNow(target, view, now), ahead: false, questionUntil: until });
      if (hold !== null) {
        takeBack();
        if (hold.reason !== 'ended') wakeAt(hold.until ?? now + LOOK_AGAIN_MS);
        return;
      }
      const say = goesFirst;
      goesFirst = null;
      say();
    }
    const due = nextJob(view, now);
    if (due === null) {
      takeBack();
      // What follows a total is due once that total was heard.
      const totalSaid = flights.some(({ job }) => job?.kind === 'total');
      if (afterTotal === 'waits' && totalSaid) wakeAt(silentFrom() ?? now);
      return;
    }
    const hold = holdOf(callNow(target, view, now));
    if (hold !== null) {
      takeBack();
      if (hold.reason !== 'ended') wakeAt(hold.until ?? now + LOOK_AGAIN_MS);
      return;
    }
    if (due.at > now) {
      takeBack();
      wakeAt(due.at);
      return;
    }
    if (queued === null) queueLine(target, due.job);
    wakeAt(now + LOOK_AGAIN_MS);
  }

  /** The words of a line said again. None while a confirmation is pending. */
  const wordAgain = (
    target: ReadingCall,
    before: Job,
    render: () => string,
    mayAsk: boolean,
  ): Worded | null => {
    given = null;
    if (confirmationPending(target)) return null;
    settle(clock.now());
    const view = viewNow();
    if (!view.available) return { text: BILL_UNAVAILABLE, states: [], telling: TELLS_NOTHING };
    // Reading the bill can bring a notice, and what is done for it can begin a confirmation.
    if (confirmationPending(target)) return null;
    const so = toldSoFar(before.kind === 'left' ? known : told);
    const job = jobAgain(view, before, so, TOLD_AT_ONCE);
    const words = wording(target, view, job);
    jobs.set(render, job);
    const goesOn = placeToGoOn(view, words.telling(toldSoFar())) !== null;
    return give(words, job, 'answer', mayAsk && goesOn && target.mayAsk());
  };

  /** The words of the answer to what the caller was not told yet. */
  const wordLeft = (target: ReadingCall, render: () => string): Worded => {
    given = null;
    settle(clock.now());
    const view = viewNow();
    if (!view.available) {
      askedNoMore();
      return { text: BILL_UNAVAILABLE, states: [], telling: TELLS_NOTHING };
    }
    const job = leftJob(view, toldSoFar(known), TOLD_AT_ONCE);
    jobs.set(render, job);
    return give(wording(target, view, job), job, 'answer', false);
  };

  /* ---------------------------------------------------------------------------------------- *
   * What the conversation tells and asks
   * ---------------------------------------------------------------------------------------- */

  const dialog: ReadingDialog = {
    level: () => level,

    readsItems: () => call !== null && level === 'items',

    setLevel(next: ReadingLevel, session: FlowSession): void {
      level = next;
      askedNoMore();
      // The caller knows by now how to set it.
      afterTotal = 'done';
      if (next !== 'items') opening = null;
      log({ event: 'readingLevel', reads: next }, 'how much of the bill is read aloud was set');
      for (const listener of levelListeners) {
        attempt('level', () => {
          listener(next);
        });
      }
      attempt('sayLevel', () => {
        takeBack();
        session.speech.say({ priority: 'answer', render: () => LEVEL_WORDS[next] });
      });
      soon();
    },

    onLevel(listener: (level: ReadingLevel) => void): void {
      levelListeners.push(listener);
    },

    sayWhatIsLeft: (session: FlowSession): boolean =>
      guarded(
        'left',
        () => {
          const target = call;
          if (target === null) return false;
          let states: readonly Question[] = [];
          const render = (): string => {
            const words = guarded('wordLeft', () => wordLeft(target, render), null);
            states = words?.states ?? [];
            return words?.text ?? '';
          };
          takeBack();
          askedNoMore();
          catchingUp = true;
          session.speech.say({ priority: 'answer', render, states: () => states });
          soon();
          return true;
        },
        false,
      ),

    untold: (): readonly string[] =>
      guarded(
        'untold',
        () => {
          if (call === null || level !== 'items') return [];
          const view = viewNow();
          if (!view.available) return [];
          const left = leftToTell(view, toldSoFar());
          const lines: string[] = [];
          for (let at = 0; at < left.length; at += TOLD_AT_ONCE) {
            lines.push(readingWords(view, left.slice(at, at + TOLD_AT_ONCE)).text);
          }
          // Facts that no words can be made of give none.
          return lines.filter((text) => text !== '');
        },
        [],
      ),

    over: (): boolean =>
      guarded(
        'over',
        () => {
          if (call === null) return true;
          const now = clock.now();
          settle(now);
          if (queued !== null || goesFirst !== null) return false;
          if (flights.some(({ job }) => job !== null)) return false;
          if (readsNothing()) return true;
          const view = viewNow();
          if (!view.available) return false;
          const due = nextJob(view, now);
          return due === null || due.at > now;
        },
        true,
      ),

    again: (last: (() => string) | null, session: FlowSession): boolean =>
      guarded(
        'again',
        () => {
          const target = call;
          const before = last === null ? undefined : jobs.get(last);
          if (target === null || before === undefined) return false;
          const job = before.kind === 'afterTotal' ? lastTotal : before;
          const asks = job.kind === 'opening' && job.asks && target.mayAsk();
          let states: readonly Question[] = [];
          const render = (): string => {
            const words = guarded('wordAgain', () => wordAgain(target, job, render, asks), null);
            states = words?.states ?? [];
            return words?.text ?? '';
          };
          takeBack();
          session.speech.say({
            priority: 'answer',
            render,
            states: () => states,
            ...(asks ? { asksBack: true } : {}),
          });
          soon();
          return true;
        },
        false,
      ),

    sayFirst(say: (() => void) | null): void {
      if (call === null) return;
      goesFirst = say;
      soon();
    },

    start(next: ReadingCall): void {
      call = next;
      told = NOTHING_TOLD;
      known = NOTHING_TOLD;
      askedNoMore();
      lastOwn = null;
      for (const line of flights) line.telling = TELLS_NOTHING;
      opening = { items: null, asked: false };
      goingOn = false;
      writtenAt = NEVER;
      readAt = NEVER;
      callerAt = null;
      cutAt = NEVER;
      cuts = 0;
      questionUntil = null;
      soon();
    },

    noticed(notice: BasketNotice): void {
      if (call === null) return;
      // The bill that comes back may hold what was scanned meanwhile.
      const written =
        notice.kind === 'applied' ? WRITES.has(notice.event.kind) : notice.view.available;
      if (written) writtenAt = clock.now();
      attempt('noticed', () => {
        // What the same step says of the bill is not known yet, so nothing is worded before it is.
        takeBack();
        tellPlace();
      });
      soon();
    },

    said({ priority, words, states }: ReadingLine): void {
      attempt('said', () => {
        const own = given;
        given = null;
        if (own !== null && own.words === words) {
          rendered = own;
          return;
        }
        rendered = null;
        let telling = TELLS_NOTHING;
        if (call !== null && states.length > 0) {
          const view = viewNow();
          if (view.available) telling = tellingStated(view, states, priority !== 'answer');
        }
        rendered = { words, priority, job: null, telling, asks: isQuestion(words) };
      });
    },

    sent(words?: string): ReadingPlace {
      const now = clock.now();
      settle(now);
      const text = words ?? rendered?.words ?? '';
      const line = rendered?.words === text ? rendered : null;
      rendered = null;
      const job = line?.job ?? null;
      const byItself = job !== null && line?.priority === 'reading';
      const takes = estimatedSpeakingMs(text);
      const flight: Flight = {
        words: text,
        job,
        byItself,
        telling: line?.telling ?? guarded('draft', tellingOfGate, TELLS_NOTHING),
        asks: line?.asks ?? false,
        endsAnswer: catchingUp && job?.kind === 'left' && !job.more,
        takes,
        sentAt: now,
        endsAt: Math.max(now, silentFrom() ?? now) + takes,
      };
      flights.push(flight);
      if (byItself) {
        queued = null;
        callerAt = null;
      }
      if (job !== null) {
        lastOwn = { job, telling: flight.telling };
        if (job.kind === 'total') lastTotal = job;
        if (job.kind === 'left') {
          catchingUp = job.more;
          endCutOff = false;
        }
        if (job.kind === 'afterTotal') afterTotal = 'done';
        if (job.kind === 'opening' && flight.asks) {
          goingOn = true;
          if (opening !== null) opening.asked = true;
        }
        attempt('place', tellPlace);
        log({ event: 'billRead', kind: job.kind }, 'a line of the bill was read aloud');
      }
      soon();
      return flight;
    },

    finished(place: ReadingPlace): void {
      const now = clock.now();
      settle(now);
      const at = flights.findIndex((line) => line === place);
      if (at !== -1) {
        for (const line of flights.splice(0, at + 1)) heard(line, now);
        restack(now);
      } else if (place === lastOver) {
        // It was over by the estimate already, and has only ended now.
        overAt = now;
        if (lastOver.job !== null) readAt = now;
        if (lastOver.asks && questionUntil !== null) questionUntil = now + QUESTION_WAIT_MS;
      }
      soon();
    },

    cut(places: readonly ReadingPlace[], by: LinesCutBy): void {
      const now = clock.now();
      settle(now);
      const named = new Set(places);
      const gone = flights.filter((line) => named.has(line));
      if (gone.length === 0) return;
      // A line that was sent before all of them, as before one that was refused, goes on being said.
      const place = flights.findIndex((line) => named.has(line));
      takeOut(gone);
      restack(now, place);
      overAt = now;
      cutAt = now;
      const own = gone.filter(({ job }) => job !== null);
      if (own.length > 0) {
        readAt = now;
        // A key that came after the line was sent is what cut it off, whatever the tracker says.
        if (by !== 'key' && own.every(({ sentAt }) => sentAt > keyAt)) cuts += 1;
        // The question was not heard, or not whole: the line that is said again asks it again.
        if (opening !== null && own.some(({ asks }) => asks)) opening.asked = false;
        // Nor was the last part of an answer: it is still to be said, as an earlier one is, with the
        // total, also when that is the one told before.
        if (own.some(({ endsAnswer }) => endsAnswer)) {
          catchingUp = true;
          endCutOff = true;
          known = { ...known, totalDoubtful: true };
        }
        attempt('place', tellPlace);
      }
      // Whoever speaks over a question may be answering it.
      const spokenOver = by === 'voice' || by === 'playback';
      if (spokenOver && gone.some(({ asks }) => asks)) {
        askedOver = now + QUESTION_WAIT_MS;
        questionUntil = askedOver;
      }
      soon();
    },

    caller(sign: CallerSign): void {
      const now = clock.now();
      settle(now);
      // Also before the call has its bill: the key that chose it may have come after the welcome.
      if (sign === 'key') endByKey(now);
      const target = call;
      if (target === null) return;
      attempt('caller', () => {
        if (sign !== 'key' && target.session.paused()) return;
        callerAt = now;
        if (sign === 'key') keyAt = now;
        if (sign !== 'sound') {
          cuts = 0;
          questionUntil = null;
          // It would no longer come right after the total.
          if (afterTotal === 'due') afterTotal = 'waits';
          for (const line of flights) line.asks = false;
          // Whatever the caller says to the question, it is not asked a second time.
          if (goingOn && opening !== null) opening.asked = true;
          goingOn = false;
        }
        takeBack();
      });
      soon();
    },

    restDeclined(): void {
      if (call === null) return;
      attempt('restDeclined', () => {
        const view = viewNow();
        if (view.available) decline(tellingBill(view));
      });
      soon();
    },

    stopped(last: (() => string) | null): void {
      if (call === null) return;
      attempt('stopped', () => {
        const now = clock.now();
        settle(now);
        const said = lastOwn;
        if (said === null || last === null || jobs.get(last) !== said.job) return;
        if ((silentFrom() ?? NEVER) < now - STOP_WITHIN_MS) return;
        const view = viewNow();
        if (!view.available) return;
        const { kind } = said.job;
        const items = kind === 'opening' || kind === 'items' || kind === 'left';
        const rest = items ? tellingBill(view) : TELLS_NOTHING;
        decline((so) => rest(said.telling(so)));
      });
      soon();
    },

    changed(): void {
      soon();
    },

    stop(): void {
      attempt('stop', takeBack);
      call = null;
      queued = null;
      goesFirst = null;
      opening = null;
      goingOn = false;
      timer?.cancel();
      timer = null;
      wakesAt = Number.POSITIVE_INFINITY;
    },
  };
  return Object.freeze(dialog);
};
