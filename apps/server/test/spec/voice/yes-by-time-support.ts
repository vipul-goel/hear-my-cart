import type { Clock } from '@hear-my-cart/domain/kernel';
import { expect } from 'vitest';

import { turnPrompt } from '../../../../../tests/support/mock-relay-caller/frames.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  type Confirmation,
  type ConfirmationRequest,
  type PlaybackTracker,
  type SessionPrompts,
  type SpeechPriority,
} from '../../../src/voice/session/index.js';
import type { DtmfKey } from '../../../src/voice/twilio/types.js';
import {
  OPENING_MS,
  buildWith,
  callSpeaks,
  callerSpeaks,
  cutOff,
  draftRequest,
  keyFrame,
  openConfirmation,
  pendingOf,
  piecePlayed,
  receive,
  settle,
  target,
  withdrawalRequest,
  wordsFrame,
  type Harness,
  type Target,
  type WireFrame,
} from './consent-harness.js';

/*
 * What the tests of when a spoken yes counts share. Each call is a real session with the real consent
 * gate and a playback tracker of the server, and every message comes as a frame of the relay socket at
 * a time that the test chooses. A test counts the consents and looks at nothing else of the gate but
 * whether the question still waits.
 *
 * Every time is counted from the end of the question itself: the instant at which the platform reports
 * the last piece of it as played. After the question comes one sentence on how to answer, which takes
 * 2.2 seconds here, as a sentence of that length did on live calls. The numbers of the rule are written
 * out, so that another value in the server fails these tests.
 */

export type Kind = 'draft' | 'withdrawal';
export const KINDS: readonly Kind[] = ['draft', 'withdrawal'];

/** The sentence after the question, and how long it takes. */
export const SENTENCE: Readonly<Record<Kind, string>> = {
  draft: 'Please say yes to send it, or no to cancel it.',
  withdrawal: 'Please say yes to withdraw it, or no to keep it.',
};
export const SENTENCE_MS = 2_200;

/** The question itself, in the pieces that the platform reports. */
export const QUESTION: Readonly<Record<Kind, readonly string[]>> = {
  draft: ['Made-up packet of tea.', 'Ask the cashier to take it off?'],
  withdrawal: ['This is a made-up offer.', 'Do you want to take back your request?'],
};

export const readbackOf = (kind: Kind): string => [...QUESTION[kind], SENTENCE[kind]].join(' ');

/** The guard window. */
export const GUARD_MS = 300;
/** A first sign of speech that comes sooner than this after the moment makes the yes early. */
export const FIRST_SIGN_MS = 300;
/** Other words that came sooner than this before a yes leave it open when the yes was begun. */
export const HANDED_OVER_MS = 2_520;

/** Clear yeses, and how long after the moment their words count: 2,520 ms and 600 ms for each word. */
export const YES_MS = 3_120;
export const YESES: Readonly<Record<Kind, readonly { text: string; countsMs: number }[]>> = {
  draft: [
    { text: 'Yes.', countsMs: 3_120 },
    { text: 'Yes please.', countsMs: 3_720 },
    { text: 'Yes, please send it.', countsMs: 4_920 },
  ],
  withdrawal: [
    { text: 'Yes.', countsMs: 3_120 },
    { text: 'Yes please.', countsMs: 3_720 },
    { text: 'Yes, please withdraw it.', countsMs: 4_920 },
  ],
};

/** The moment, when the end of the question is known by itself: that end plus the guard window. */
export const OWN_MOMENT = GUARD_MS;
/** The end of the whole message, and the moment when only that end is known. The gate arms then. */
export const WHOLE_END = SENTENCE_MS;
export const WHOLE_MOMENT = WHOLE_END + GUARD_MS;

/** So long after unfinished words an interrupted reading is read again, when no more words come. */
export const UNFINISHED_WAIT_MS = 5_000;
/** The same after words that the platform handed over as finished. */
export const FINISHED_WAIT_MS = 1_500;

/** One frame at its time, counted from the end of the question. */
export interface At {
  readonly at: number;
  readonly frame: WireFrame;
}

export interface Piece {
  readonly text: string;
  readonly takesMs: number;
}

const QUESTION_PIECE_MS = 1_400;

/** The question piece by piece and the sentence after it as a piece of its own. */
export const ownPieces = (kind: Kind, sentenceMs = SENTENCE_MS): Piece[] => [
  ...QUESTION[kind].map((text) => ({ text, takesMs: QUESTION_PIECE_MS })),
  { text: SENTENCE[kind], takesMs: sentenceMs },
];

/** The last sentence of the question and the sentence after it in one piece. */
export const joinedPieces = (kind: Kind): Piece[] => {
  const [first = '', last = ''] = QUESTION[kind];
  return [
    { text: first, takesMs: QUESTION_PIECE_MS },
    { text: `${last} ${SENTENCE[kind]}`, takesMs: QUESTION_PIECE_MS + SENTENCE_MS },
  ];
};

/** What the platform reports of one stretch of speech. The question ends at 0, the whole at `endsAt`. */
export function playback(pieces: readonly Piece[], endsAt = SENTENCE_MS): At[] {
  const whole = pieces.reduce((sum, { takesMs }) => sum + takesMs, 0);
  let at = endsAt - whole;
  const frames: At[] = [{ at, frame: callSpeaks('on') }];
  for (const { text, takesMs } of pieces) {
    at += takesMs;
    frames.push({ at, frame: piecePlayed(text) });
  }
  frames.push({ at, frame: callSpeaks('off') });
  return frames;
}

/**
 * The first reading of the question, each sentence reported as it ends, as live calls mostly had it. On
 * the two calls of 31 December 2026 the times of six answers showed that the question was reported by
 * itself when another sentence followed it. That is worked out from the times, and is no promise of the
 * platform.
 */
export const played = (kind: Kind, sentenceMs = SENTENCE_MS): At[] =>
  playback(ownPieces(kind, sentenceMs), sentenceMs);
export const playedJoined = (kind: Kind): At[] => playback(joinedPieces(kind));

/* ------------------------------------------------------------------------------------------ *
 * What the caller does
 * ------------------------------------------------------------------------------------------ */

export const SIGNS = {
  speaking: callerSpeaks('on'),
  stopped: callerSpeaks('off'),
  unreadable: callerSpeaks('started'),
  partial: wordsFrame('ye', false),
  interim: turnPrompt('ye', { last: false, turnState: 'interim' }),
  start: turnPrompt('ye', { last: false, turnState: 'start' }),
} as const satisfies Record<string, WireFrame>;
export type SignName = keyof typeof SIGNS;
/** The signs that are unfinished prompts. */
export const UNFINISHED = ['partial', 'interim', 'start'] as const satisfies readonly SignName[];

export const sign = (name: SignName, at: number): At => ({ at, frame: SIGNS[name] });
export const words = (text: string, at: number): At => ({ at, frame: wordsFrame(text) });
export const yes = (at: number): At => words('Yes.', at);
export const key = (digit: DtmfKey, at: number): At => ({ at, frame: keyFrame(digit) });
export const interrupt = (at: number): At => ({ at, frame: cutOff('Made-up') });

/** The caller is heard over what plays, which stops at once. The words come 834 ms after that. */
export function cutByVoice(frames: readonly At[], at: number, text: string): At[] {
  return [
    ...frames.filter((frame) => frame.at < at),
    sign('speaking', at),
    { at, frame: callSpeaks('off') },
    { at, frame: piecePlayed('Made') },
    interrupt(at),
    words(text, at + 834),
  ];
}

/** A key stops what plays. */
export function cutByKey(frames: readonly At[], at: number, digit: DtmfKey): At[] {
  return [
    ...frames.filter((frame) => frame.at < at),
    key(digit, at),
    { at, frame: callSpeaks('off') },
    { at, frame: piecePlayed('Made') },
    interrupt(at),
  ];
}

/* ------------------------------------------------------------------------------------------ *
 * The call
 * ------------------------------------------------------------------------------------------ */

export interface AskOptions {
  readonly readback?: string;
  /** A line that the call says right before the question, in the same stretch of speech. */
  readonly before?: string;
  /**
   * A line that the call says before the question. The caller speaks before any of it is reported, and
   * the platform tells nothing more of it: it may still be played together with the question, or not.
   */
  readonly unheard?: string;
  /**
   * A line that the call says before the question, in a stretch of its own. The platform reports that
   * the call began to speak and stopped, and no piece of the line: it has had its turn.
   */
  readonly withoutPiece?: string;
  /** The tracker that the phone call has when nothing is set. */
  readonly defaultTracker?: boolean;
  /** The lines that the session speaks on its own. Default: those of the harness. */
  readonly prompts?: SessionPrompts;
}

export class AskedCall {
  readonly h: Harness<PlaybackTracker>;
  readonly kind: Kind;
  readonly opened: Confirmation;
  readonly readback: string;
  /** The bill line or the request that the question is about. */
  readonly target: Target = target();
  /** The clock time at which the question ended. */
  #zero: number | null = null;

  constructor(kind: Kind, options: AskOptions = {}) {
    const { readback = readbackOf(kind), before, unheard, withoutPiece } = options;
    const { defaultTracker = false, prompts } = options;
    this.kind = kind;
    this.readback = readback;
    this.h = buildWith<PlaybackTracker>(
      (deps) =>
        defaultTracker ? createFailClosedPlaybackTracker() : createEventPlaybackTracker(deps),
      { readsAnswers: true, ...(prompts === undefined ? {} : { prompts }) },
    );
    const { flow } = this.h;
    // Words that are neither a yes nor a no are worked out at once, with nothing said to them.
    flow.onSpeech = (_text, session) => {
      const latest = flow.speechTurns.at(-1);
      if (latest !== undefined) session.gate.understood(latest.turn);
    };
    const spec = { readback, target: this.target };
    const request = (clock: Clock): ConfirmationRequest =>
      kind === 'draft' ? draftRequest(clock, spec) : withdrawalRequest(clock, spec);
    const earlier = unheard ?? withoutPiece;
    if (earlier === undefined) {
      this.opened = openConfirmation(this.h, (clock) => {
        if (before !== undefined) this.say(before);
        return request(clock);
      });
      expect(this.h.port.texts()).toEqual(before === undefined ? [readback] : [before, readback]);
      return;
    }
    flow.onStarted = () => {
      this.say(earlier);
    };
    this.h.session.start();
    settle(this.h);
    this.h.scheduler.advanceBy(OPENING_MS);
    if (unheard !== undefined) {
      receive(this.h, cutOff(''), wordsFrame('Hello there.'));
    } else {
      receive(this.h, callSpeaks('on'));
      this.h.scheduler.advanceBy(QUESTION_PIECE_MS);
      receive(this.h, callSpeaks('off'));
    }
    const opened = flow.lastSession?.gate.begin(request(this.h.scheduler));
    if (opened === undefined) throw new Error('The call has not started.');
    this.opened = opened;
    settle(this.h);
    expect(this.h.port.texts()).toEqual([earlier, readback]);
  }

  /** The call says a line of its own. */
  say(line: string, priority: SpeechPriority = 'answer'): void {
    this.h.flow.lastSession?.speech.say({ priority, render: () => line });
  }

  /** Milliseconds since the question ended. */
  now(): number {
    return this.#zero === null ? Number.NEGATIVE_INFINITY : this.h.scheduler.now() - this.#zero;
  }

  /**
   * The frames in the order of their times; those of one time in the order given. The first ones of a
   * reading say when its question will have ended: the speech begins a moment after now.
   */
  run(...frames: readonly At[]): this {
    const { scheduler } = this.h;
    const ordered = [...frames].sort((one, other) => one.at - other.at);
    const [first] = ordered;
    if (first === undefined) return this;
    this.#zero ??= scheduler.now() + OPENING_MS - first.at;
    for (const { at, frame } of ordered) {
      this.to(at);
      receive(this.h, frame);
    }
    return this;
  }

  /** Lets the time pass until so long after the end of the question. */
  to(at: number): this {
    const left = at - this.now();
    if (!(left >= 0)) throw new Error('That time has passed.');
    this.h.scheduler.advanceBy(left);
    return this;
  }

  /** Another reading has just been sent. From now on, times count from the end of its question. */
  readAgain(): this {
    settle(this.h);
    expect(this.h.port.texts().at(-1), 'the question is read again').toBe(this.readback);
    expect(this.state(), 'only a reading can arm the gate').toBe('reading');
    this.#zero = null;
    return this;
  }

  state(): string {
    return this.h.session.gate.pending()?.state ?? 'none';
  }

  /** How often something was sent or withdrawn. */
  consents(): number {
    return this.h.flow.consents.length;
  }

  /** Nothing was sent or withdrawn, and the question still waits. */
  expectNothing(why = 'nothing was sent or withdrawn'): this {
    expect(this.h.flow.consents, why).toEqual([]);
    expect(this.h.flow.endings, 'nothing has ended').toEqual([]);
    expect(pendingOf(this.h).id).toBe(this.opened.id);
    return this;
  }

  /** The yes just said did nothing, and the caller is asked again at once. */
  expectAskedAgain(why?: string): this {
    this.expectNothing(why);
    expect(this.h.flow.speeches, 'the yes is worked out by nobody').not.toContain('Yes.');
    return this.readAgain();
  }

  /** It was done exactly once, for this question. */
  expectOnce(why = 'exactly once'): this {
    expect(
      this.h.flow.consents.map(({ id }) => id),
      why,
    ).toEqual([this.opened.id]);
    expect(this.h.flow.endings).toEqual([]);
    expect(this.h.session.gate.pending()).toBeNull();
    return this;
  }
}

export const ask = (kind: Kind, options?: AskOptions): AskedCall => new AskedCall(kind, options);
