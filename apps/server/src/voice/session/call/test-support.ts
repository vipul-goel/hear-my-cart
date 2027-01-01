import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type AppLogger,
  type LineCapture,
} from '../../../logging/index.js';
import { yesNo } from '../../dialog/spoken/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { DtmfKey, OutboundRelayMessage } from '../../twilio/types.js';
import { createEventPlaybackTracker, createFailClosedPlaybackTracker } from '../playback/index.js';
import {
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  piece,
  sentencesOf,
  type Wire,
} from '../playback/test-support.js';
import type {
  CallFlow,
  CallSession,
  CallSessionDeps,
  ConfirmationRequest,
  FlowSession,
  PlaybackTracker,
  SpeechPriority,
  SpeechTurn,
  UtteranceId,
} from '../types.js';
import { createCallSession } from './call-session.js';
import { SPEECH_PER_WORD_MS, WORDS_HANDED_OVER_MS, countSpokenWords } from './certainly-after.js';

/*
 * One call for tests that play the platform's messages to it: the real session, gate and speech
 * queue, with a tracker that a phone call can have. Every text, key and identifier is made up.
 */

export const GUARD_MS = 300;
export const QUIET_MS = 1_500;
export const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
/** The two pieces the readback is played in. */
export const [FIRST_PIECE = '', LAST_PIECE = ''] = sentencesOf(READBACK);
export const UNCERTAIN = 'I could not tell that you heard all of it. Nothing was sent.';
export const NOT_COUNTED = 'That answer sent nothing yet. Here is the question again.';
export const TOO_EARLY = 'That answer may have come too soon. Here is the question again.';
export const YES_OR_NO = 'Is that a yes or a no?';
export const GIVEN_UP = 'I cannot tell that you hear me. Nothing was sent.';

/**
 * How long after whatever came before them a caller begins words, for it to be known when they began:
 * words that are begun sooner after other words show nothing.
 */
export const WELL_AFTER_MS = WORDS_HANDED_OVER_MS;
/**
 * How long a caller who begins that late speaks these words, for them to come late enough after any
 * moment before that.
 */
export const spokenForMs = (words: string): number => SPEECH_PER_WORD_MS * countSpokenWords(words);

export type Track = (scheduler: FakeScheduler, logger: AppLogger) => PlaybackTracker;
export const eventTracker: Track = (clock, logger) => createEventPlaybackTracker({ clock, logger });
/** The trackers a phone call can have. */
export const TRACKERS: readonly { readonly name: string; readonly track: Track }[] = [
  { name: 'the fail-closed tracker', track: () => createFailClosedPlaybackTracker() },
  { name: 'the event tracker', track: eventTracker },
];

const captures: LineCapture[] = [];
afterEach(() => {
  for (const capture of captures.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  }
});

export interface CallHarness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  /** What the call has logged. */
  readonly capture: LineCapture;
  /** What the flow was told, in order. */
  readonly told: string[];
  /** What the flow does with a key it is handed. */
  onKey: (key: DtmfKey, session: FlowSession) => void;
  /** What the flow does with the caller's words it is handed. */
  onSpeech: (turn: SpeechTurn, session: FlowSession) => void;
  /** The texts sent since this was asked last. */
  fresh(): string[];
  /** Messages arrive, one after another at the same time. */
  hear(...wires: readonly Wire[]): void;
  /** What waits to be sent is sent. */
  send(): void;
  say(priority: SpeechPriority, words: string): UtteranceId;
  /** Opens a confirmation, whose readback then waits to be sent. */
  ask(request?: Partial<ConfirmationRequest>): void;
  /**
   * Opens a confirmation and says its readback, of which a second is played and nothing reported yet.
   */
  asking(): void;
  /**
   * The same, with the first piece reported, the question by itself, and 400 ms more: the time of a
   * yes then counts from the end of that piece and the guard window.
   */
  reading(): void;
}

export interface CallHarnessOptions {
  /** What judges a spoken answer: the closed list as a rule; null for a call that has no judge. */
  readonly readAnswer?: NonNullable<CallSessionDeps['readAnswer']> | null;
  /**
   * True gives a flow that takes the reports of its lines: `told` then holds `finished: <words>` for
   * a line that has finished, and `cut by <what>: <words> | <words>` for lines cut off or refused.
   */
  readonly takesReports?: boolean;
}

/** The parts of a flow that take the reports of its lines, each put into `told`. */
function reportsInto(told: string[]): Pick<CallFlow, 'lineSent' | 'linesCut'> {
  const wordsOf = new Map<() => void, string>();
  return {
    lineSent: (words = '') => {
      const finished = (): void => {
        told.push(`finished: ${words}`);
      };
      wordsOf.set(finished, words);
      return finished;
    },
    linesCut: ({ by, lines }) => {
      told.push(`cut by ${by}: ${lines.map((line) => wordsOf.get(line)).join(' | ')}`);
    },
  };
}

export function harness(
  track: Track,
  { readAnswer = yesNo, takesReports = false }: CallHarnessOptions = {},
): CallHarness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  captures.push(capture);
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const sent: OutboundRelayMessage[] = [];
  const told: string[] = [];
  let read = 0;
  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => UNCERTAIN,
      answerNotCounted: () => NOT_COUNTED,
      answerTooEarly: () => TOO_EARLY,
      yesOrNo: () => YES_OR_NO,
      stillUncertain: () => GIVEN_UP,
      readbackStopped: () => 'The message was interrupted three times.',
      feedLoss: () => 'There is a connection problem.',
    },
    started: () => undefined,
    key: (key, session) => {
      told.push('key');
      h.onKey(key, session);
    },
    digitsCollected: () => undefined,
    speech: (turn, session) => {
      told.push('speech');
      h.onSpeech(turn, session);
    },
    consented: () => told.push('consented'),
    confirmationEnded: (_, reason) => told.push(reason),
    gateKey: (result) => told.push(`key ${result}`),
    gateAnswer: (result) => told.push(`answer ${result}`),
    callerActive: () => told.push('caller active'),
    ended: () => undefined,
    ...(takesReports ? reportsInto(told) : {}),
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: { open: true, send: (message) => sent.push(message) > 0, close: () => undefined },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: 750 },
    tracker: track(scheduler, logger),
    flow,
    ...(readAnswer === null ? {} : { readAnswer }),
  });
  const h: CallHarness = {
    session,
    scheduler,
    capture,
    told,
    onKey: () => undefined,
    onSpeech: () => undefined,
    fresh() {
      const texts = sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));
      const more = texts.slice(read);
      read = texts.length;
      return more;
    },
    hear: (...wires) => {
      for (const wire of wires) session.onMessage(inbound(wire));
    },
    send: () => {
      scheduler.advanceBy(0);
    },
    say: (priority, words) => session.speech.say({ priority, render: () => words }),
    ask: (request = {}) => {
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
        targetVersion: VersionSchema.parse(5),
        currentTargetVersion: () => VersionSchema.parse(5),
        readback: () => READBACK,
        expiresAt: scheduler.now() + 45_000,
        ...request,
      });
    },
    asking() {
      h.ask();
      h.send();
      expect(h.fresh()).toEqual([READBACK]);
      scheduler.advanceBy(300);
      h.hear(SPEECH_ON);
      scheduler.advanceBy(1_000);
    },
    reading() {
      h.asking();
      h.hear(piece(FIRST_PIECE));
      scheduler.advanceBy(400);
    },
  };
  session.start();
  return h;
}

/** The ways in which the platform can report that the readback was played. */
export const PLAYED = ['as one piece', 'with its question as a piece by itself'] as const;
export type Played = (typeof PLAYED)[number];

/** How long after its question a readback is over, when it is played like this by `questionEnds`. */
export const restMs = (played: Played): number => (played === 'as one piece' ? 0 : 100);

/**
 * The question of a readback that is being said comes to its end now, as far as the call can know: the
 * moment that a yes must have begun after is `GUARD_MS` from here. Played as one piece the readback is
 * over then too, and otherwise `restMs` later.
 */
export function questionEnds(h: CallHarness, played: Played): void {
  if (played === 'as one piece') {
    h.hear(piece(READBACK), SPEECH_OFF);
    return;
  }
  h.hear(piece(FIRST_PIECE));
  h.scheduler.schedule(restMs(played), () => {
    h.hear(piece(LAST_PIECE), SPEECH_OFF);
  });
}

/** The pending confirmation, as far as an interruption can change it. */
export const pending = (h: CallHarness) => {
  const now = h.session.gate.pending();
  return now === null
    ? null
    : { state: now.state, reading: now.utteranceId !== null, interruptions: now.interruptions };
};
export const UNDISTURBED = { state: 'reading', reading: true, interruptions: 0 };
export const LOST = { state: 'reading', reading: false, interruptions: 1 };

/** Messages with the time each comes after the one before it. */
export function later(
  h: CallHarness,
  ...steps: readonly (readonly [afterMs: number, wire: Wire])[]
): void {
  for (const [afterMs, wire] of steps) {
    h.scheduler.advanceBy(afterMs);
    h.hear(wire);
  }
}
