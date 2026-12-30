import {
  CallHandleSchema,
  DraftIdSchema,
  RequestIdSchema,
  VersionSchema,
  type Version,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { expect } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import { createTurnSerialiser } from '../turns/index.js';
import type {
  Confirmation,
  ConfirmationSubject,
  ConsentGateDeps,
  GateAnswerResult,
  PlaybackAnswer,
  PlaybackTracker,
  ReadingContext,
  SpeechStart,
  SpokenReply,
  Turn,
  Utterance,
  UtteranceId,
  YesNoAnswer,
} from '../types.js';
import { createGate, type CallConsentGate, type SilentCall } from './consent-gate.js';

/*
 * The consent gate alone, for tests of what it does with a spoken answer and in a silence
 * (docs/FEATURES.md, section 6.5). Its lines are the real ones. The stand-in speech queue holds every
 * line until the test has it sent, and knows as the real one does which line was sent last. The
 * stand-in tracker answers for each line what the test has it answer, with or without telling the
 * gate, and can fail to answer. It does not know when a part of a line had been played, nor whether a
 * line is certainly still to be heard, unless the test gives it a way to answer that.
 */

export const GUARD_MS = 300;
export const QUIET_MS = 1_500;
/** How long a confirmation lasts. */
export const LIFE_MS = 45_000;
/** The version of the target as it is read back, and after a change. */
export const VERSION = VersionSchema.parse(5);
export const CHANGED = VersionSchema.parse(6);

export type Subject = ConfirmationSubject['kind'];
export const SUBJECTS = ['draft', 'withdrawal'] as const satisfies readonly Subject[];

const SUBJECT_OF: Readonly<Record<Subject, ConfirmationSubject>> = {
  draft: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
  withdrawal: { kind: 'withdrawal', requestId: RequestIdSchema.parse('request-a') },
};

/** The question each kind of confirmation is read with. */
export const QUESTION: Readonly<Record<Subject, string>> = {
  draft: 'Ask the cashier to change two packets to one?',
  withdrawal: 'Do you want to withdraw your request for tea?',
};
/** Said in place of a question that has no words now. */
export const WITHHELD = 'I cannot read that now.';
/** A line of the call that is not the gate's. */
export const OTHER = 'Your total is twenty rupees.';

/** What the stand-in tracker does when it is asked about a line: it answers, or it fails to. */
export type Answering = PlaybackAnswer | 'throws';

export interface GateHarness {
  readonly gate: CallConsentGate;
  readonly scheduler: FakeScheduler;
  readonly subject: Subject;
  /** How far the gate's clock is ahead of its timers: one that is due has not run yet. */
  clockAheadMs: number;
  /** The version of the target as it is now; null when the target is gone. */
  version: Version | null;
  /** Runs each time the gate reads the target, before it is given the version. */
  onTargetRead: () => void;
  /** Whether the question has words now. */
  readable: boolean;
  /** For each confirmation that is over, `consented` or the reason it ended, in order. */
  readonly over: string[];
  /** What the gate asked of the answers it was given: when each began, and after which reading. */
  readonly asked: { readonly moments: number[]; readonly readings: UtteranceId[] };
  readonly errors: unknown[];
  /** Every line that was said, oldest first. */
  readonly said: { readonly id: UtteranceId; readonly text: string }[];
  begin(): Confirmation;
  /** Sends every line that waits, and gives their words. */
  fresh(): string[];
  /** The queue renders this line once more, and gives its words. */
  renderAgain(id: UtteranceId): string;
  /** The call says something else, after sending what waits. */
  sayOther(): void;
  /** The pending confirmation; fails the test when none is pending. */
  current(): Confirmation;
  /** The reading the pending confirmation names; fails the test when it names none. */
  reading(): UtteranceId;
  /** The tracker answers this for the reading, or for another line, from now on, and says so. */
  report(answer: Answering, id?: UtteranceId): void;
  /** The same, but it tells nobody. */
  know(answer: Answering, id?: UtteranceId): void;
  /** The question is said, heard to its end, and the guard window passes: the gate is armed. */
  heardToTheEnd(): void;
  /** A turn begins for words of the caller, which ends the one before it. */
  turn(): Turn;
  /** Whether this reading is the last thing said. */
  readonly questionLast: (reading: UtteranceId) => boolean;
  /**
   * The gate is given an answer: one that the caller certainly began after any moment, in a turn of
   * its own, and with the last thing said as the queue knows it. What the test gives replaces that.
   */
  reply(answer: YesNoAnswer, given?: Partial<SpokenReply>): GateAnswerResult;
  /**
   * Nobody has spoken for a while. The caller has given no sign on this call, unless the test says
   * when, and with the last thing said as the queue knows it.
   */
  silent(given?: Partial<SilentCall>): void;
}

export interface GateHarnessOptions {
  /** A tracker to use in place of the stand-in. The test tells it itself what it needs to know. */
  readonly tracker?: PlaybackTracker;
  /** How the stand-in tracker says when a beginning of a line had been played. */
  readonly playedUpTo?: PlaybackTracker['playedUpTo'];
  /** How the stand-in tracker says whether a line is certainly still to be heard. */
  readonly stillToBeHeard?: PlaybackTracker['stillToBeHeard'];
  /** The words of a reading, in place of the question alone. */
  readonly words?: () => string;
  /** False for a queue that cannot say the one line after which the question stays the last. */
  readonly saysFor?: boolean;
  /** Runs as the gate asks for the words of a reading, with what it tells of the readings before. */
  readonly onReading?: (reading: ReadingContext) => void;
  /** Runs inside every effect, after it is recorded. */
  readonly onOver?: (h: GateHarness, kind: string, confirmation: Confirmation) => void;
}

interface Line {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  readonly asksFor: UtteranceId | null;
  state: 'waiting' | 'sent' | 'dropped';
}

export function gateHarness(
  subject: Subject = 'draft',
  options: GateHarnessOptions = {},
): GateHarness {
  const { tracker, playedUpTo, stillToBeHeard, words, saysFor = true, onReading, onOver } = options;
  const scheduler = createFakeScheduler(1_000_000);
  const answers = new Map<UtteranceId, Answering>();
  const listeners = new Set<(id: UtteranceId) => void>();
  const standIn: PlaybackTracker = {
    variant: 'scripted',
    utteranceSent: () => undefined,
    observe: () => undefined,
    answer(id) {
      const answer = answers.get(id) ?? 'not-finished';
      if (answer === 'throws') throw new Error('the tracker failed');
      return answer;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observedShapes: () => [],
    ...(playedUpTo === undefined ? {} : { playedUpTo }),
    ...(stillToBeHeard === undefined ? {} : { stillToBeHeard }),
  };
  const used = tracker ?? standIn;

  const lines: Line[] = [];
  const said: { id: UtteranceId; text: string }[] = [];
  let last: UtteranceId | null = null;
  const errors: unknown[] = [];
  const over: string[] = [];
  const asked: { moments: number[]; readings: UtteranceId[] } = { moments: [], readings: [] };
  const turns = createTurnSerialiser();

  const queue = (utterance: Utterance, asksFor: UtteranceId | null = null): UtteranceId => {
    const id = `u${String(lines.length + 1)}` as UtteranceId;
    lines.push({ id, utterance, asksFor, state: 'waiting' });
    return id;
  };
  const speech: ConsentGateDeps['speech'] = {
    say: (utterance) => queue(utterance),
    ...(saysFor
      ? { sayFor: (reading: UtteranceId, utterance: Utterance) => queue(utterance, reading) }
      : {}),
    cancel(id) {
      const line = lines.find((item) => item.id === id);
      if (line?.state !== 'waiting') return false;
      line.state = 'dropped';
      return true;
    },
  };
  const ended = (kind: string, confirmation: Confirmation): void => {
    over.push(kind);
    onOver?.(h, kind, confirmation);
  };

  const gate = createGate(
    {
      call: CallHandleSchema.parse('call-handle'),
      clock: { now: () => scheduler.now() + h.clockAheadMs },
      scheduler,
      guardMs: GUARD_MS,
      quietMs: QUIET_MS,
      tracker: used,
      speech,
      prompts: sessionPrompts,
      effects: {
        consented: (confirmation) => {
          ended('consented', confirmation);
        },
        ended: (confirmation, reason) => {
          ended(reason, confirmation);
        },
      },
    },
    { reportError: (error) => errors.push(error) },
  );

  const h: GateHarness = {
    gate,
    scheduler,
    subject,
    clockAheadMs: 0,
    version: VERSION,
    onTargetRead: () => undefined,
    readable: true,
    over,
    asked,
    errors,
    begin: () =>
      gate.begin({
        subject: SUBJECT_OF[subject],
        targetVersion: VERSION,
        currentTargetVersion: () => {
          h.onTargetRead();
          return h.version;
        },
        readback: (reading) => {
          onReading?.(reading);
          return h.readable ? (words?.() ?? QUESTION[subject]) : '';
        },
        readbackWithheld: () => WITHHELD,
        expiresAt: scheduler.now() + LIFE_MS,
      }),
    said,
    fresh() {
      const before = said.length;
      for (const line of lines) {
        if (line.state !== 'waiting') continue;
        const text = line.utterance.render();
        line.state = text === '' ? 'dropped' : 'sent';
        if (text === '') continue;
        said.push({ id: line.id, text });
        if (line.asksFor === null || line.asksFor !== last) last = line.id;
        used.utteranceSent({ id: line.id, priority: 'answer', text, sentAt: scheduler.now() });
      }
      return said.slice(before).map((line) => line.text);
    },
    renderAgain(id) {
      const line = lines.find((item) => item.id === id);
      if (line === undefined) throw new Error('no such line');
      return line.utterance.render();
    },
    sayOther() {
      queue({ priority: 'answer', render: () => OTHER });
      expect(h.fresh()).toContain(OTHER);
    },
    current() {
      const pending = gate.pending();
      if (pending === null) throw new Error('nothing is pending');
      return pending;
    },
    reading() {
      const id = h.current().utteranceId;
      if (id === null) throw new Error('no reading is in flight');
      return id;
    },
    report(answer, id = h.reading()) {
      answers.set(id, answer);
      for (const listener of listeners) listener(id);
    },
    know(answer, id = h.reading()) {
      answers.set(id, answer);
    },
    heardToTheEnd() {
      h.fresh();
      h.report('finished');
      scheduler.advanceBy(GUARD_MS);
      expect(h.current().state, 'the question was heard').toBe('armed');
    },
    turn: () => turns.begin(),
    questionLast: (reading) => reading === last,
    reply: (answer, given = {}) =>
      gate.answered({
        turn: given.turn ?? turns.begin(),
        answer,
        began: (moment: number): SpeechStart => {
          asked.moments.push(moment);
          return given.began === undefined ? 'after' : given.began(moment);
        },
        questionLast: (reading: UtteranceId): boolean => {
          asked.readings.push(reading);
          return (given.questionLast ?? h.questionLast)(reading);
        },
      }),
    silent: (given = {}) => {
      gate.silent({ callerAt: null, wordless: false, questionLast: h.questionLast, ...given });
    },
  };
  return h;
}
