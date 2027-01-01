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

export const READING_LEVELS = ['items', 'totals', 'nothing'] as const;
/**
 * How much the call reads by itself:
 * - `items`: every item, every change and the total, with the store's offers. The default. The alerts
 *   that the shopper turned on add nothing of their own then;
 * - `totals`: the total alone, each time it has changed and scanning pauses. The alerts work;
 * - `nothing`: nothing. The alerts work.
 * What the shopper has been told is followed in every one of them, so a shopper who goes back to
 * `items` is told what differs, and nothing twice.
 */
export type ReadingLevel = (typeof READING_LEVELS)[number];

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
   * lines, counted from 0. Told again when the place moves, as the reading goes on without an answer
   * or the bill changes, and with null once nothing is left to go on with.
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
  /** The shopper wants no more of the bill read out: the rest counts as told. */
  restDeclined(): void;
  /** Something else of the call changed that may hold the reading, or no longer does. */
  changed(): void;
  /** The basket went or the call is over: nothing more is said, and no timer is left. */
  stop(): void;
}

/** What the reading may say beside the bill. */
export interface ReadingOptions {
  /** Said once in a call, as a line of its own right after the first total. */
  readonly afterFirstTotal?: string;
}

/** Builds the reading of one call. Building it reads nothing, starts no timer and says nothing. */
export type CreateReadingDialog = (
  deps: Pick<DialogDeps, 'facades' | 'clock' | 'scheduler' | 'logger' | 'config'>,
  options?: ReadingOptions,
) => ReadingDialog;
