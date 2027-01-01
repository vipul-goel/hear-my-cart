import { CommandIdSchema } from '@hear-my-cart/contracts';
import { afterEach, expect } from 'vitest';

import { createLineCapture, createLogger } from '../../../../logging/index.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  type PlaybackTracker,
  type SentUtterance,
  type SpeechPriority,
  type UtteranceId,
} from '../../../session/index.js';
import { SPEECH_ON, cutOff, inbound, type Wire } from '../../../session/playback/test-support.js';
import { COFFEE, wordsResolver, type WordsResolver } from '../../controller/key-lines-support.js';
import {
  conversationHarness,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from '../../controller/test-support.js';
import type { ReadingDialog } from '../index.js';

/*
 * A whole call that reads the bill by itself, for the tests of the conversation with the reading
 * (docs/FEATURES.md, F03 and F06; docs/TEST_PLAN.md, T05 and T06): the harness of the conversation's
 * own tests, with every part it has on a real call. The playback tracker is the one of a phone call,
 * which can say nothing about a line, unless a test takes the scripted one.
 *
 * Every line that the socket takes is kept with its priority and with whether a confirmation was
 * pending at that moment. After each test every call is checked: no line of the reading was sent
 * between a question and its yes, and no step of the reading or of the conversation failed.
 */

/** A line that the socket has taken. */
export interface SentLine {
  readonly id: UtteranceId;
  /** By the call's clock. */
  readonly at: number;
  readonly priority: SpeechPriority;
  readonly text: string;
  /** True when a confirmation was pending as it was sent. */
  readonly pending: boolean;
}

export interface ReadingCallOptions extends Omit<
  ConversationHarnessOptions,
  'start' | 'reads' | 'track' | 'flow'
> {
  /** Default: a staffed call. */
  readonly mode?: 'staffed' | 'solo';
  /**
   * Default: the tracker that never says that a line is over, as on a phone call. `event` goes by what
   * the platform reports of the call's speech, which the test then has to send.
   */
  readonly tracker?: 'failClosed' | 'scripted' | 'event';
  /** True for a call in which a step of the conversation is made to fail. */
  readonly mayFail?: boolean;
  /** Told of each line in the step in which the socket takes it, from the welcome on. */
  readonly onLine?: (line: SentLine) => void;
}

export interface CallThatReads {
  readonly h: ConversationHarness;
  readonly reading: ReadingDialog;
  /** Every line sent, oldest first. */
  readonly lines: readonly SentLine[];
  /** The texts sent since this or `timed` was asked last. */
  fresh(): string[];
  /** The same, each after the milliseconds from the moment that was asked last. */
  timed(): (readonly [afterMs: number, text: string])[];
  /** Moves the time on until nothing more was sent for a minute, and gives the texts. */
  heardOut(): Promise<string[]>;
  /** Messages of the platform, one right after the other. */
  hear(...wires: readonly Wire[]): void;
}

const calls: { readonly call: CallThatReads; readonly mayFail: boolean }[] = [];

afterEach(() => {
  for (const { call, mayFail } of calls.splice(0)) {
    const between = call.lines.filter(({ priority, pending }) => priority === 'reading' && pending);
    expect(between, 'lines of the reading between a question and its yes').toEqual([]);
    const events = call.h.capture.records().map(({ event }) => event);
    expect(events, 'a step of the reading failed').not.toContain('readingFailed');
    if (!mayFail) {
      expect(events, 'a step of the conversation failed').not.toContain('conversationFailed');
    }
  }
});

/** The tracker of the platform's events, on a clock that the call has only once it is built. */
const eventTracker = (now: () => number): PlaybackTracker =>
  createEventPlaybackTracker({
    clock: { now },
    logger: createLogger({ destination: createLineCapture().destination }),
  });

/** The call as it reaches its bill: its first line is sent, and nothing after it yet. */
export async function callThatReads(options: ReadingCallOptions = {}): Promise<CallThatReads> {
  const { mode = 'staffed', tracker = 'failClosed', mayFail = false, ...others } = options;
  const { parts, onLine, ...rest } = others;
  const lines: SentLine[] = [];
  let reading: ReadingDialog | undefined;
  const h: ConversationHarness = conversationHarness({
    spokenOnBasket: true,
    ...rest,
    start: mode === 'staffed' ? 'linked' : 'unpaired',
    reads: true,
    parts: (real, deps) => {
      const built = parts === undefined ? real : parts(real, deps);
      reading = built.reading;
      return built;
    },
    track: (scripted): PlaybackTracker => {
      const base = {
        scripted: () => scripted,
        failClosed: createFailClosedPlaybackTracker,
        event: () => eventTracker(() => h.scheduler.now()),
      }[tracker]();
      return {
        variant: base.variant,
        utteranceSent(utterance: SentUtterance) {
          const { id, sentAt: at, priority, text } = utterance;
          const line = { id, at, priority, text, pending: h.callSession.gate.pending() !== null };
          lines.push(line);
          base.utteranceSent(utterance);
          onLine?.(line);
        },
        observe: (message) => {
          base.observe(message);
        },
        answer: (id) => base.answer(id),
        onChange: (listener) => base.onChange(listener),
        observedShapes: () => base.observedShapes(),
      };
    },
  });
  if (reading === undefined) throw new Error('The call was built without a reading.');

  let read = 0;
  let readAt = h.scheduler.now();
  const call: CallThatReads = {
    h,
    reading,
    lines,
    fresh: () => call.timed().map(([, text]) => text),
    timed() {
      const from = readAt;
      const more = lines.slice(read).map(({ at, text }) => [at - from, text] as const);
      read = lines.length;
      readAt = h.scheduler.now();
      return more;
    },
    async heardOut() {
      for (let count = -1; count !== lines.length;) {
        count = lines.length;
        await h.settle(60_000);
      }
      return call.fresh();
    },
    hear(...wires) {
      for (const wire of wires) h.callSession.onMessage(inbound(wire));
    },
  };
  calls.push({ call, mayFail });
  await h.settle();
  call.fresh();
  // The key cuts the welcome off, and the platform reports that a moment later.
  call.hear(SPEECH_ON);
  h.press(mode === 'staffed' ? '2' : '1');
  call.hear(...cutOff());
  await h.settle();
  return call;
}

/** The same call once everything was said that was on the bill as it reached it. */
export async function callUnderWay(options: ReadingCallOptions = {}): Promise<CallThatReads> {
  const call = await callThatReads(options);
  await call.heardOut();
  return call;
}

/** A call with a resolver that reads the caller's words as the test says, with no model. */
export interface AskingCall {
  readonly call: CallThatReads;
  readonly resolver: WordsResolver;
}

/** Such a call, once everything was said that was on the bill as it reached it. */
export async function quietCall(
  options: Omit<ReadingCallOptions, 'parts'> = {},
): Promise<AskingCall> {
  const resolver = wordsResolver();
  const call = await callUnderWay({ ...options, parts: (real) => ({ ...real, resolver }) });
  call.h.fresh();
  return { call, resolver };
}

/**
 * The cashier, real or simulated, approves the open request for the removal of the instant coffee
 * (`sendRemoval`), and the register takes it off.
 */
export function approveAndVerify({ h }: CallThatReads): void {
  const request = h.fakes.request.open();
  if (request === null) throw new Error('expected a request open');
  const now = h.scheduler.now();
  h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  });
  const removed = h.fakes.register.setQuantity(COFFEE, 0);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: removed.version,
      quantity: 0,
      discountPaise: 0,
    },
  });
}

/** The texts of the reading among the lines sent since `lines` had this length. */
export const readSince = ({ lines }: CallThatReads, from: number): string[] =>
  lines
    .slice(from)
    .filter(({ priority }) => priority === 'reading')
    .map(({ text }) => text);
