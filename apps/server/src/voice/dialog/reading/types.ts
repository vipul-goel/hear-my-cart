import type { ReadingLevel } from '@hear-my-cart/contracts';

import type { BasketNotice, Question } from '../../../services/facade.js';
import type { FlowSession, LinesCutBy, SpeechPriority } from '../../session/types.js';
import type { DialogDeps } from '../types.js';

/*
 * The contract of the reading of the bill: without being asked, the call says what is on the bill,
 * then each item as it is scanned, every change of quantity, removal and discount, and the total
 * once scanning pauses (docs/FEATURES.md, F03). A shopper who says nothing is to know the bill as
 * well as one who sees the screen.
 *
 * The conversation builds one reading for a call and tells it what happens in it. The reading
 * subscribes to nothing itself, takes no step through a facade and asks no language model: it reads
 * the bill, and queues lines at the `reading` priority through the session it is given.
 */

/**
 * How much the call reads by itself, as the shopper sets it in words:
 * - `items`: every item, every change and the total, with the store's offers. The default. The alerts
 *   that the shopper turned on add nothing of their own then;
 * - `totals`: the total alone, each time it has changed and scanning pauses. The alerts work;
 * - `nothing`: nothing. The alerts work.
 * What the shopper has been told is followed in every one of them, so a shopper who goes back to
 * `items` is told what differs, and nothing twice.
 */
export { READING_LEVELS, type ReadingLevel } from '@hear-my-cart/contracts';

/** What the reading asks the call it reads to, from `start` until `stop`. */
export interface ReadingCall {
  /** The conversation's view of the session: every line of the reading is queued through it. */
  readonly session: FlowSession;
  /** True while words of the caller are being worked out, or may still come after a sound. */
  workingOut(): boolean;
  /** True while the keypad menu is open, its quantity entry included. */
  menuOpen(): boolean;
  /** True when a yes said next would be taken up as the answer to a question of the reading. */
  mayAsk(): boolean;
  /** True when the call would take a request up, so that the words may say what can be asked for. */
  mayOffer(): boolean;
  /**
   * The reading has asked whether to go on: a yes goes on with the bill from this place among its
   * lines, counted from 0. It is the first item that was not told yet, and never one that was told and
   * has changed since, which the reading tells as a change; with such changes alone it is the end of
   * the lines. Told again when the place moves, as the reading goes on without an answer or the bill
   * changes, and with null once nothing is left to go on with.
   */
  goOnFrom(place: number | null): void;
}

/** A line of the call that has just been rendered to words, whoever queued it. */
export interface ReadingLine {
  readonly priority: SpeechPriority;
  readonly words: string;
  /** The facts of the bill that the words state (`Utterance.states`). */
  readonly states: readonly Question[];
}

/** Stands for one line that the call has sent, for the reports about it. */
export interface ReadingPlace {
  /** The words as they were sent. Never logged. */
  readonly words: string;
}

/**
 * A sign of the caller:
 * - `sound`: speech with no words yet, or none at all. While speech is paused it holds nothing, since
 *   the reading goes on then;
 * - `words`: a whole utterance, whatever becomes of it;
 * - `key`: a key.
 */
export type CallerSign = 'sound' | 'words' | 'key';

/** The reading of the bill in one call. No method throws. */
export interface ReadingDialog {
  /** How much is read now, or will be once the call has a bill. */
  level(): ReadingLevel;
  /**
   * True while every item and every change of the bill is read, so that nobody else has to tell one:
   * from `start` until `stop`, at the level `items`.
   */
  readsItems(): boolean;
  /** Sets how much is read, and says so as an answer. */
  setLevel(level: ReadingLevel, session: FlowSession): void;
  /** Calls the listener after each `setLevel`, before its answer is queued. */
  onLevel(listener: (level: ReadingLevel) => void): void;
  /**
   * Answers what the shopper has not been told yet, at every level: what differs on the bill now from
   * what they heard, and the total; or that nothing is new, and the total. What does not go into one
   * line follows as lines of the reading, also when nothing else is read, and so does any part that was
   * cut off, until the shopper says "stop" or sets how much is read. It counts as told. A rest
   * that the shopper declined (`restDeclined`, `stopped`) was not told, so it is part of the answer.
   * False when the call has no bill: then nothing was done.
   */
  sayWhatIsLeft(session: FlowSession): boolean;
  /**
   * The lines with what the reading still had to tell of the items on the bill, for a call that is about
   * to end: every item, count, price and discount that differs from what was told, and every removal, from
   * the bill as it is now, in the reading's own sentences and as many of them as it takes. Without the
   * total, the store's offers and what follows the first total. What is being said now counts as told, and
   * so does what the shopper declined (`restDeclined`, `stopped`). None when nothing is left, while less
   * than every item is read, while the bill cannot be read, and before `start` and after `stop`. It queues
   * nothing and changes nothing, so a line that waits in the queue is among them: whoever says them stops
   * the reading.
   */
  untold(): readonly string[];
  /**
   * True when nothing is left to say now and no line of the reading waits or is being said. While
   * the pause before a total still runs, that total is not left to say yet: an item scanned meanwhile
   * comes first. Once the pause is over it is, until it has been said. True before `start` and after
   * `stop`. False while the bill is not known, since it is not known then what is left, unless
   * nothing is to be read.
   */
  over(): boolean;
  /**
   * Says the last line of the reading again, as an answer, when `last` is that line: the render
   * function of the last line the call has said. It is worded afresh, from the bill as it is when it
   * is said: the same items, or the total. False when `last` is no line of the reading: then nothing
   * was done.
   */
  again(last: (() => string) | null, session: FlowSession): boolean;
  /**
   * Calls `say` once, as soon as a line that the call says by itself may be said again after the caller:
   * once all holds that hold a line of the reading are over, whatever is read, but for the wait for an
   * answer to a question that was cut off. What `say` queues goes before anything of the reading, which
   * waits for it. It takes the place of one that still waits; null takes that one back. Nothing is
   * called before `start` or after `stop`.
   */
  sayFirst(say: (() => void) | null): void;
  /** The call can hear about a bill now: what is on it is read, and what comes. */
  start(call: ReadingCall): void;
  /** A notice of the call's query facade, whose view already shows it. */
  noticed(notice: BasketNotice): void;
  /** A line queued through the conversation's view of the session was rendered to words. */
  said(line: ReadingLine): void;
  /** The socket has taken an utterance with these words, whoever queued it. */
  sent(words?: string): ReadingPlace;
  /** An utterance was reported as finished. */
  finished(place: ReadingPlace): void;
  /** Utterances were cut off or refused (`LinesCut`). */
  cut(places: readonly ReadingPlace[], by: LinesCutBy): void;
  /** The caller spoke or pressed something. */
  caller(sign: CallerSign): void;
  /** The shopper wants no more of the bill read out now: the rest is not read by itself any more. */
  restDeclined(): void;
  /**
   * The shopper said "stop" and nothing else. When `last`, the render function of the last line the
   * call has said, is a line of the reading that was being said or had just ended, that line is not
   * said again. After a line with items, the other items that are left by now are not read by itself
   * either, and the total still is; after the total, the items scanned since still are. What comes on
   * the bill later is read as ever. Any other line, and nothing is done.
   */
  stopped(last: (() => string) | null): void;
  /** Something else of the call changed that may hold the reading, or no longer does. */
  changed(): void;
  /** The basket went or the call is over: nothing more is said, and no timer is left. */
  stop(): void;
}

/** What the reading may say beside the bill. */
export interface ReadingOptions {
  /**
   * Said once in a call, as a line of its own right after the first total of a bill with items, and
   * not at all once the shopper has set how much is read.
   */
  readonly afterFirstTotal?: string;
}

/** Builds the reading of one call. Building it reads nothing, starts no timer and says nothing. */
export type CreateReadingDialog = (
  deps: Pick<DialogDeps, 'facades' | 'clock' | 'scheduler' | 'logger' | 'config'>,
  options?: ReadingOptions,
) => ReadingDialog;
