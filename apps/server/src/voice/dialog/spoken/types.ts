import { PAIRING_CODE_DIGITS } from '@hear-my-cart/domain/pairing';

import type { ConfirmationSubject, YesNoAnswer } from '../../session/types.js';

/*
 * What can be told from a caller's words without the language model. The call uses it before the
 * caller is linked, at the welcome, in the code entry and at the store and lane question; and after
 * that for short commands, for the answer to a question that waits for a yes or a no, and for the
 * answer to whether the call shall go on with a list.
 * Each matcher is a pure function over one final transcript: no clock, no session, no log and no
 * facade. It takes the transcript only as a whole: closed lists of phrases, and for a code number
 * words and numerals. It gives one of a few fixed results, or the digits said, never the caller's
 * other words, and never throws, whatever it is given. In doubt the result is the one on which
 * nothing is sent and no code is read.
 */

/**
 * The question a yes or no answers. It matters only for the forms that name an act, such as "send
 * it": they are a yes only to the question they fit.
 * - `draft`: shall the call ask the cashier for a change?
 * - `withdrawal`: shall the call withdraw the open request?
 * - `lane`: shall the call connect to the store and lane it read out?
 */
export type YesNoQuestion = ConfirmationSubject['kind'] | 'lane';

/** What the caller said to a yes or no question. */
export type ReadYesNo = (transcript: string, question: YesNoQuestion) => YesNoAnswer;

/** The digits in a caller's words. They are caller input: never logged. */
export type SpokenDigits =
  /** At least one digit, in the order said, as the characters 0 to 9. */
  | { readonly kind: 'digits'; readonly digits: string }
  /** The words hold no digit and no number. */
  | { readonly kind: 'none' }
  /** The digits cannot be told for certain, or stand beside words that are no part of a code. */
  | { readonly kind: 'unclear' };

export type ReadSpokenDigits = (transcript: string) => SpokenDigits;

/** How many digits a pairing code has. */
export const SPOKEN_CODE_LENGTH = PAIRING_CODE_DIGITS;

/** What the caller chose at the welcome. */
export type WelcomeChoice =
  /** The solo demo. */
  | { readonly kind: 'solo' }
  /** The caller has a code from the cashier, and has not said it yet. */
  | { readonly kind: 'staffed' }
  /** The caller said the code at once: exactly `SPOKEN_CODE_LENGTH` digits. Never logged. */
  | { readonly kind: 'code'; readonly digits: string }
  /** The choices again. */
  | { readonly kind: 'repeat' }
  /** Which keys there are. */
  | { readonly kind: 'keys' }
  | { readonly kind: 'unclear' };

export type ReadWelcomeChoice = (transcript: string) => WelcomeChoice;

export const CALL_COMMANDS = [
  'finished',
  'stopListening',
  'repeat',
  'help',
  'keys',
  'status',
  'cancel',
  'readItems',
  'readTotals',
  'readNothing',
  'whatIsLeft',
] as const;
/**
 * A short whole sentence that steers the call itself.
 * - `finished`: the caller is done. It never means payment.
 * - `stopListening`: pause speech interpretation, as star does.
 * - `repeat`: say the last answer again.
 * - `help`: what the caller can say.
 * - `keys`: which keys there are.
 * - `status`: how the caller's request stands, as the key 6 tells it.
 * - `cancel`: drop what is being asked.
 * - `readItems`, `readTotals`, `readNothing`: how much of the bill the call reads aloud from now on:
 *   every item, only the totals, or nothing.
 * - `whatIsLeft`: what of the bill the caller was not told yet.
 */
export type CallCommand = (typeof CALL_COMMANDS)[number];

/** The command, or null when the words are anything else. */
export type ReadCallCommand = (transcript: string) => CallCommand | null;

/**
 * The answer to "Shall I go on?" after a part of a list: `more` for the next part, `enough` for no
 * more of it. It answers that question alone, and sends, withdraws and cancels nothing.
 */
export type GoOnReply = 'more' | 'enough';

/** What the caller said to "Shall I go on?", or null when the words are anything else. */
export type ReadGoOnReply = (transcript: string) => GoOnReply | null;

/** What the caller said in the code entry. */
export type CodeReply =
  /** Digits, no digit at all, or words that are not certain (`SpokenDigits`). */
  | SpokenDigits
  /** No digit, but a word that takes back what was said before: "no", "sorry", "start again". */
  | { readonly kind: 'correction' }
  /** The prompt again. */
  | { readonly kind: 'repeat' }
  /** Which keys there are. */
  | { readonly kind: 'keys' }
  /** What the caller can say there. */
  | { readonly kind: 'help' }
  /** Out of the code entry, back to the choices of the welcome: "go back", "I don't have a code". */
  | { readonly kind: 'back' };

export type ReadCodeReply = (transcript: string) => CodeReply;

/** What the caller said at the store and lane question. */
export type LaneReply = YesNoAnswer | Extract<CallCommand, 'repeat' | 'keys' | 'help'>;

export type ReadLaneReply = (transcript: string) => LaneReply;
