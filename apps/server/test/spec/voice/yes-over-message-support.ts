import type { SessionPrompts } from '../../../src/voice/session/index.js';
import {
  OPENING_MS,
  PROMPTS,
  callSpeaks,
  callerSpeaks,
  cutOff,
  piecePlayed,
  receive,
  type WireFrame,
} from './consent-harness.js';
import {
  ask,
  joinedPieces,
  ownPieces,
  readbackOf,
  type AskOptions,
  type AskedCall,
  type Kind,
  type Piece,
} from './yes-by-time-support.js';

/*
 * The platform's side of a call whose caller answers while the message plays: whatever the call says
 * is played one line after another in one stretch of speech for as long as there is something to play,
 * and each piece is reported as it ends. Lines that are sent while others play join them, as live
 * calls have shown. That final words can come while the stretch is open was not seen on one.
 */

/* What the caller hears for an answer, word for word (docs/FEATURES.md, section 6.5). */

export const TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};
export const COULD_NOT_CONFIRM: Readonly<Record<Kind, string>> = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};
export const STILL_CANNOT_TELL: Readonly<Record<Kind, string>> = {
  draft:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  withdrawal:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
};
const NOT_COUNTED: Readonly<Record<Kind, string>> = {
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
};
const SAID: SessionPrompts = {
  ...PROMPTS,
  answerTooEarly: (kind) => TOO_EARLY[kind],
  answerNotCounted: (kind) => NOT_COUNTED[kind],
  consentUncertain: (kind = 'draft') => COULD_NOT_CONFIRM[kind],
  stillUncertain: (kind) => STILL_CANNOT_TELL[kind],
  yesOrNo: () => 'Please say yes or no.',
};

/** A question sent just now, on a call that says these lines. */
export const askWithWords = (
  kind: Kind,
  options: Pick<AskOptions, 'defaultTracker' | 'readback'> = {},
): AskedCall => ask(kind, { ...options, prompts: SAID });

/** Which end the platform tells: the question's by itself, or only that of the whole message. */
export type Reported = 'the question by itself' | 'the question and the sentence after it as one';
export const WAYS: readonly Reported[] = [
  'the question by itself',
  'the question and the sentence after it as one',
];

export type Place = 'over the question' | 'over the sentence after it';
export const PLACES: readonly Place[] = ['over the question', 'over the sentence after it'];

/** How long a line of the call's own takes to play. */
const LINE_MS = 1_400;
/** How long the question itself takes in `ownPieces`, before the sentence after it begins. */
const QUESTION_MS = 1_400;
/** How far into the question, or into the sentence after it, the caller answers. */
const INTO_MS = 500;
const MOST_PIECES = 500;

/** A frame of the caller, so many milliseconds after the one before it. */
export type After = readonly [afterMs: number, frame: WireFrame];

export class Playing {
  readonly call: AskedCall;
  readonly #reported: Reported;
  #open = false;
  /** How many pieces of all that was said were reported as played or cut off. */
  #done = 0;
  /** How long the piece that plays has been playing. */
  #elapsed = 0;
  #seen = 1;

  constructor(call: AskedCall, reported: Reported = 'the question by itself') {
    this.call = call;
    this.#reported = reported;
  }

  /** The pieces of everything said. A line is one piece, but for the question of `readbackOf`. */
  #pieces(): Piece[] {
    const { h, kind } = this.call;
    const readback = readbackOf(kind);
    const reading = this.#reported === 'the question by itself' ? ownPieces : joinedPieces;
    return h.port
      .texts()
      .flatMap((line) => (line === readback ? reading(kind) : [{ text: line, takesMs: LINE_MS }]));
  }

  #waiting(): number {
    return this.#pieces().length - this.#done;
  }

  /** So much time passes. The piece that plays goes on. */
  pass(ms: number): this {
    this.call.h.scheduler.advanceBy(ms);
    if (this.#open) this.#elapsed += ms;
    return this;
  }

  /** The first sound of what was said. */
  open(): this {
    if (this.#open) return this;
    this.pass(OPENING_MS);
    receive(this.call.h, callSpeaks('on'));
    this.#open = true;
    this.#elapsed = 0;
    return this;
  }

  /** Plays until only so many pieces are left, each reported as it ends. */
  #downTo(left: number): void {
    this.open();
    for (let round = 0; this.#waiting() > left; round += 1) {
      if (round > MOST_PIECES) throw new Error('The call does not stop talking.');
      const piece = this.#pieces()[this.#done];
      if (piece === undefined) throw new Error('There is nothing to play.');
      this.pass(Math.max(0, piece.takesMs - this.#elapsed));
      receive(this.call.h, piecePlayed(piece.text));
      this.#done += 1;
      this.#elapsed = 0;
    }
  }

  /** The newest reading is played up to this place, and goes on playing. */
  upTo(place: Place): this {
    const own = this.#reported === 'the question by itself';
    const overQuestion = place === 'over the question';
    this.#downTo(own && overQuestion ? 2 : 1);
    return this.pass(INTO_MS + (own || overQuestion ? 0 : QUESTION_MS));
  }

  /** So much of what was said is played, each piece reported as it ends. The last one goes on. */
  playFor(ms: number): this {
    this.open();
    let left = ms;
    for (let round = 0; ; round += 1) {
      if (round > MOST_PIECES) throw new Error('The call does not stop talking.');
      const rest = (this.#pieces()[this.#done]?.takesMs ?? 0) - this.#elapsed;
      if (rest > left || this.#waiting() <= 1) return this.pass(left);
      left -= rest;
      this.#downTo(this.#waiting() - 1);
    }
  }

  /** Only the sentence after the question is still to be played: the question has just ended. */
  toTheEndOfTheQuestion(): this {
    this.#downTo(1);
    return this;
  }

  /** Everything is played, and the platform reports nothing more: not that the call stopped. */
  withoutTheClose(): this {
    this.#downTo(0);
    return this;
  }

  /** Everything is played to its end, and reported so. */
  toTheEnd(): this {
    this.#downTo(0);
    receive(this.call.h, callSpeaks('off'));
    this.#open = false;
    return this;
  }

  /** The caller's voice cuts everything off. The words come `wordsAfterMs` after the `interrupt`. */
  cutByVoice(words: WireFrame, wordsAfterMs: number): string[] {
    const { h } = this.call;
    // The platform reports the part of the piece that was played before the cut.
    const part = (this.#pieces()[this.#done]?.text ?? '').split(' ').slice(0, 2).join(' ');
    receive(h, callerSpeaks('on'));
    if (this.#open) receive(h, callSpeaks('off'), piecePlayed(part));
    receive(h, cutOff(part));
    this.#open = false;
    this.#done = this.#pieces().length;
    this.pass(wordsAfterMs);
    receive(h, words);
    return this.said();
  }

  /** The caller's frames. Gives what the call says to them. */
  caller(...frames: readonly After[]): string[] {
    for (const [afterMs, frame] of frames) {
      this.pass(afterMs);
      receive(this.call.h, frame);
    }
    return this.said();
  }

  /** Every line since this was last asked. The first reading is not among them. */
  said(): string[] {
    const lines = this.call.h.port.texts().slice(this.#seen);
    this.#seen += lines.length;
    return lines;
  }
}
