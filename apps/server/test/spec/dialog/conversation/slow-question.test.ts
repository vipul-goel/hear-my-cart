import { CallHandleSchema, CallSidSchema, type Request } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { relayFrame } from '../../../../../../tests/support/mock-relay-caller/frames.js';
import {
  SPEECH_SPACING_MS,
  createSpeechPlayer,
  waitToSpeakMs,
  type SpeechPlayer,
} from '../../../../../../tests/support/mock-relay-caller/speech.js';
import { createFakeIntentProvider } from '../../../../src/ai/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../../src/logging/index.js';
import { approve } from '../../../../src/voice/dialog/controller/spoken-facts-support.js';
import {
  GUARD_MS,
  QUIET_MS,
  configFor,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { WAITING_LINE_AFTER_MS } from '../../../../src/voice/dialog/controller/waiting-line.js';
import { apartFromTheReading } from '../../../../src/voice/dialog/reading/in-log/test-support.js';
import { yesNo } from '../../../../src/voice/dialog/spoken/index.js';
import {
  createCallSession,
  createEventPlaybackTracker,
} from '../../../../src/voice/session/index.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import { relayMessages } from '../../../../src/voice/twilio/messages/index.js';
import { BILL_READ, BILL_READ_MS, flowThatReads, type FlowThatReads } from '../reading-support.js';
import {
  FEED_LOSS,
  TURN_MS,
  aboutItem,
  lineOf,
  replyWith,
  scriptModel,
  type CallModel,
  type ModelReply,
} from './call-support.js';
import {
  CLARIFY,
  COFFEE_TO_ONE,
  DO_YOU_MEAN_COFFEE,
  HOLD_WAIT_MS,
  KEYPAD_WITH_NOTHING_PENDING,
  MAKE_COFFEE_ONE,
  NOT_COUNTED,
  RECOVERY_SECOND_IN_A_ROW,
  RECOVERY_WITH_NOTHING_PENDING,
  REMOVE_TEA,
  REQUEST_OPEN,
  TOTAL,
  expectNothingSent,
  expectNothingWithdrawn,
  expectSentOnce,
  expectWithdrawnOnce,
  modelFails,
  pendingOf,
  removal,
  setTo,
  theTotal,
  type Subject,
} from './question-back-support.js';

/*
 * A question that takes long, and an answer that is lost (docs/TRD.md, sections 11.3, 9.4 and 20;
 * docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06 and T12).
 *
 * A caller who has had no answer 1.5 seconds after a question was handed on hears "One moment.",
 * once for that question, and only while the question is open and no confirmation waits. While one
 * waits, its question comes again right after the answer.
 * An answer or a failure line that the caller's voice cut off before any of it was heard is said
 * again first, once, when the new words are nothing new; the line for those words follows it. The
 * lost line is dropped when the call has said an outcome, a safety line, a correction, or one of its
 * facts since.
 *
 * Each call is a staffed call over the sample bill with the real call session, consent gate, dialog
 * modules and event tracker, fake facades, a scripted model and a fake clock. The platform's side of
 * speech is played in the order live calls have shown, so a readback counts as heard only when the
 * platform has reported it so.
 *
 * The call reads its bill by itself (docs/FEATURES.md, F03): the whole of it at the link, which is
 * heard out before a test begins, and every change of it behind everything else. What it reads is no
 * part of the lists here. The helper that leaves it out goes by the log of the call, and fails when
 * such a line stands between a question and its answer.
 */

/* ------------------------------------------------------------------------------------------ *
 * The words the caller hears, word for word
 * ------------------------------------------------------------------------------------------ */

const ONE_MOMENT = 'One moment.';
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';
const NOTHING_HERE = 'That key does nothing here. Press 0 for help.';
const CANNOT_HELP =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
const CANNOT_HELP_REQUEST_OPEN =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and how your request stands. Say help for examples.";
/** While the bill cannot be checked the call does not say what it could tell. */
const CANNOT_HELP_UNCHECKED = "I can't help with that. Say help to hear what you can ask.";
/** The same from the second failure in a row on. */
const CANNOT_HELP_AGAIN = "I can't help with that. Press 0 for help.";
/** The same while a confirmation waits: its question comes right after it. */
const CANNOT_HELP_WHILE_READING = "I can't help with that.";
const WHICH_ITEM = 'Which item do you mean?';
/** By what is read: a request, or an offer to withdraw one. */
const NOT_CONFIRMED = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  offer:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
} as const;
const COFFEE_READBACK =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const ONE_PACKET_NOW = `Your bill now shows one packet. ${TOTAL_900}`;
/** The alert of a change of the coffee the caller follows. */
const ONE_PACKET_ALERT = 'One packet of instant coffee is on the register.';
/**
 * A line that a yes or a 1 could answer: a readback or a withdraw offer, whatever follows its
 * question, or a line that asks for a yes or offers the key 1.
 */
const OFFERS_ONE =
  /\bpress 1\b|\bsay yes\b|\bAsk the cashier (?:to|for) [^?]*\?|^Do you want to withdraw [^?]*\?/i;

/* What the caller says. */
const HELLO = 'Hello, are you there?';
const RICE_PRICE = 'How much is the rice?';
const TEA_PRICE = 'How much is the tea?';
const THE_COFFEE = 'The coffee.';
const SAY_AGAIN = 'Please say that again.';
const FOLLOW = 'Follow the coffee.';
const WHAT_STATUS = 'What about my request?';

const UNSUPPORTED: ModelReply = replyWith({ kind: 'unsupported' });

/** Longer than the bound, shorter than the model's time limit. */
const SLOW_MS = 2_500;
/** Up to the last moment at which nothing is said yet. */
const JUST_BEFORE_MS = WAITING_LINE_AFTER_MS - 1;

/* ------------------------------------------------------------------------------------------ *
 * A call on which the platform reports speech
 * ------------------------------------------------------------------------------------------ */

interface Call {
  readonly h: ConversationHarness;
  readonly model: CallModel;
  readonly player: SpeechPlayer;
  readonly pass: (ms: number) => Promise<void>;
}

interface CallOptions {
  /** The configuration's environment. Default: none, so every value is its default. */
  readonly env?: Record<string, string>;
  /** True when the platform has reported no speech yet, though the call has spoken. */
  readonly silentPlatform?: boolean;
  /**
   * True for a shopper who has nothing read by itself once the bill was read out at the link. Only for
   * them are the alerts told that they turn on.
   */
  readonly readsNothing?: boolean;
}

/** What these tests and the shared helpers use of a call. */
type CallHarness = Pick<
  ConversationHarness,
  | 'scheduler'
  | 'config'
  | 'fakes'
  | 'callSession'
  | 'intents'
  | 'capture'
  | 'said'
  | 'fresh'
  | 'press'
  | 'interrupt'
  | 'settle'
  | 'hangUp'
>;

const captures: LineCapture[] = [];

afterEach(() => {
  for (const capture of captures.splice(0)) {
    const logged = capture.textWithoutLoggerNumbers();
    expect(logged, 'a log line holds a keypad character').not.toMatch(KEYPAD_CHARACTER);
  }
});

/** Hands one frame of the platform to the call. */
function send(h: CallHarness, frame: Readonly<Record<string, unknown>>): void {
  const message = relayMessages.parseInbound(JSON.stringify(frame));
  if (message.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(message);
}

/**
 * A call as the server makes one, linked to its lane: the call flow talks to the session itself, and
 * the event tracker, not the test, says what was played.
 */
function startCall(env: Record<string, string>): {
  readonly h: CallHarness;
  readonly reads: FlowThatReads['reads'];
} {
  const scheduler = createFakeScheduler(1_000_000);
  const config = configFor(env);
  const capture = createLineCapture();
  captures.push(capture);
  const handle = CallHandleSchema.parse('slowquestioncall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const fakes = createFakeFacades({ clock: scheduler, call: handle, start: 'linked' });
  const parts = { config, logger, clock: scheduler, scheduler };
  const intents = createFakeIntentProvider({ ...parts, timeoutMs: config.timing.modelTimeoutMs });
  const { flow, reads } = flowThatReads({ ...parts, call: handle, intents, facades: fakes });
  const lines: string[] = [];
  /** How many lines there were at the last look, and how many of them it and those before it gave. */
  let seen = 0;
  let given = 0;
  let open = true;
  const callSession = createCallSession({
    ...parts,
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'e'.repeat(32)) },
    port: {
      get open() {
        return open;
      },
      send(message) {
        if (open && message.type === 'text') lines.push(message.token);
        return open;
      },
      close() {
        open = false;
      },
    },
    messages: relayMessages,
    timing: config.timing,
    tracker: createEventPlaybackTracker({ clock: scheduler, logger }),
    flow,
    readAnswer: yesNo,
  });
  callSession.start();
  const h: CallHarness = {
    scheduler,
    config,
    fakes,
    callSession,
    intents,
    capture,
    said: () => [...lines],
    // Without what the call reads of its bill by itself.
    fresh() {
      if (lines.length === seen) return [];
      seen = lines.length;
      const { said } = apartFromTheReading(capture.records(), handle, lines);
      const recent = said.slice(given);
      given = said.length;
      return recent;
    },
    press(keys) {
      for (const digit of keys) send(h, relayFrame('dtmf', { digit }));
    },
    interrupt() {
      send(h, relayFrame('interrupt', { spokenSoFar: '' }));
    },
    async settle(ms = 0) {
      await scheduler.advanceByAsync(0);
      if (ms > 0) await scheduler.advanceByAsync(ms);
    },
    hangUp() {
      callSession.onClosed('socket');
    },
  };
  return { h, reads };
}

/**
 * A staffed call. Its opening lines, the bill read out among them, were played to their end, and by
 * default reported so.
 */
async function openCall({
  env = {},
  silentPlatform = false,
  readsNothing = false,
}: CallOptions = {}): Promise<Call> {
  const { h: started, reads } = startCall(env);
  // The shared helpers ask for the whole test call and read only what `CallHarness` has.
  const h = started as ConversationHarness;
  await h.settle();
  h.press('2');
  await h.settle();
  const pass = (ms: number): Promise<void> => h.settle(ms);
  const player = createSpeechPlayer({
    lines: () => h.said(),
    send: (frame) => {
      send(h, frame);
    },
    sync: () => h.settle(),
  });
  // The first words after the link are used only when they surely began after it, so some time passes
  // before the caller speaks. A silent platform reports nothing in it: only the clock moves.
  if (silentPlatform) await pass(BILL_READ_MS);
  for (let waited = 0; !silentPlatform && h.said().at(-1) !== BILL_READ.at(-1); waited += 100) {
    if (waited > BILL_READ_MS) throw new Error('The bill was not read out.');
    if (player.unheard().length > 0) await player.playOut({ pass });
    else await pass(100);
  }
  if (!silentPlatform) await player.playOut({ pass });
  expect(h.said().slice(-BILL_READ.length), 'the bill, read out').toEqual(BILL_READ);
  expect(h.fresh().at(-1), 'the call is linked').toMatch(/^Connected\./);
  if (readsNothing) {
    reads('nothing');
    await player.playOut({ pass });
    expect(h.fresh(), 'the call says that it reads no more').toHaveLength(1);
  }
  const model = scriptModel(h);
  model.answer(HELLO, UNSUPPORTED);
  model.answer(TOTAL, theTotal());
  return { h, model, player, pass };
}

/** The caller asks in silence. Gives what is said at once. */
async function ask({ h, player, pass }: Call, words: string): Promise<string[]> {
  await player.speak(words, { pass });
  return h.fresh();
}

/** Lets time pass and gives what was said meanwhile. */
async function after({ h }: Call, ms: number): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

/** Presses a key and gives what is said at once. */
async function press({ h }: Call, key: string): Promise<string[]> {
  h.press(key);
  await h.settle();
  return h.fresh();
}

/** The caller asks a slow question and has heard "One moment.", at the bound and not before. */
async function askAndWait(call: Call, words: string): Promise<void> {
  expect(await ask(call, words), 'nothing is said at once').toEqual([]);
  expect(await after(call, JUST_BEFORE_MS), 'nothing just before the bound').toEqual([]);
  expect(await after(call, 1), 'at the bound').toEqual([ONE_MOMENT]);
}

/** A line and when it was said, in milliseconds since the watch began. */
type Said = readonly [at: number, line: string];

/** Lets time pass in small steps and notes when each line is said. */
async function watch(call: Call, ms: number): Promise<Said[]> {
  const step = 10;
  const said: Said[] = call.h.fresh().map((line) => [0, line]);
  for (let at = step; at <= ms; at += step) {
    for (const line of await after(call, step)) said.push([at, line]);
  }
  return said;
}

/** Everything still unheard is played to its end, and nothing is said meanwhile. */
async function hearOut(call: Call): Promise<void> {
  await call.player.playOut({ pass: call.pass });
  expect(call.h.fresh(), 'nothing is said while it plays').toEqual([]);
}

/** The gate arms once the guard window after the end of the reading has passed, not before. */
async function expectArming({ h }: Call): Promise<void> {
  expect(pendingOf(h).state, 'as the reading ends').toBe('reading');
  await h.settle(GUARD_MS - 1);
  expect(pendingOf(h).state, 'just before the end of the guard window').toBe('reading');
  await h.settle(1);
  expect(pendingOf(h).state, 'at the end of the guard window').toBe('armed');
}

/** One fresh 1 sends the coffee request once, and a second 1 sends nothing more. */
async function expectOneSend(call: Call, mark: number): Promise<void> {
  expectNothingSent(call.h, mark, 'before the fresh 1');
  await press(call, '1');
  await press(call, '1');
  await call.h.settle(TURN_MS);
  expectSentOnce(call.h, mark, COFFEE_TO_ONE);
}

/* ------------------------------------------------------------------------------------------ *
 * While a confirmation waits
 * ------------------------------------------------------------------------------------------ */

/** A draft or a withdraw offer whose reading was sent and has not begun to play. */
interface Waiting extends Call {
  readonly reading: string;
  /** How many facade calls there were before the confirmation. */
  readonly mark: number;
  /** Fails unless nothing was sent or withdrawn since the confirmation began. */
  expectNothing(when: string): void;
  /** Fails unless the request was sent, or withdrawn, exactly once since then. */
  expectOnce(): void;
}

async function waitingFor(subject: Subject): Promise<Waiting> {
  const call = await openCall();
  const { h, model, player, pass } = call;
  model.answer(MAKE_COFFEE_ONE, setTo('instant coffee', 1));
  let mark = h.fakes.calls.length;
  const asked = await ask(call, MAKE_COFFEE_ONE);
  expect(asked).toEqual([COFFEE_READBACK]);
  if (subject === 'draft') {
    return {
      ...call,
      reading: COFFEE_READBACK,
      mark,
      expectNothing: (when) => {
        expectNothingSent(h, mark, when);
      },
      expectOnce: () => {
        expectSentOnce(h, mark, COFFEE_TO_ONE);
      },
    };
  }
  await hearOut(call);
  await expectArming(call);
  await press(call, '1');
  await player.playOut({ pass });
  await h.settle(TURN_MS);
  h.fresh();
  const request = h.fakes.request.open();
  if (request === null) throw new Error('No request is open.');
  mark = h.fakes.calls.length;
  const offered = await press(call, '6');
  const reading = offered.at(-1) ?? '';
  expect(reading, 'the offer').toBe(
    'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.',
  );
  expect(pendingOf(h).subject.kind).toBe('withdrawal');
  return {
    ...call,
    reading,
    mark,
    expectNothing: (when) => {
      expectNothingWithdrawn(h, mark, request, when);
    },
    expectOnce: () => {
      expectWithdrawnOnce(h, mark, request);
    },
  };
}

const SUBJECTS = [
  { subject: 'draft', what: 'a request read back', once: 'sends it once' },
  { subject: 'offer', what: 'an offer to withdraw', once: 'withdraws the request once' },
] as const;
const SPEEDS = [
  { speed: 'at once', delayMs: 0 },
  { speed: 'after 2.5 seconds', delayMs: SLOW_MS },
] as const;
const EACH_WAIT = SUBJECTS.flatMap((subject) => SPEEDS.map((speed) => ({ ...subject, ...speed })));

describe('[T06] [T12] a slow question while a confirmation waits for its answer', () => {
  it.each(EACH_WAIT)(
    '[T06] [T12] asked over the reading of $what and answered $speed: the reading comes right after the answer, and before it only when the quiet window ended first; no "One moment." is said, a 1 over it does nothing, it arms after its end, and one fresh 1 $once',
    async ({ subject, delayMs }) => {
      const call = await waitingFor(subject);
      const { h, model, player, pass, reading } = call;
      model.answer(TOTAL, theTotal(delayMs));
      await player.startPlaying({ pass, sentences: 1 });
      await player.cutByVoice(TOTAL, { pass });

      const answered: readonly Said[] = [
        [delayMs, TOTAL_1140],
        [delayMs, reading],
      ];
      expect(await watch(call, TURN_MS), 'everything said, and when').toEqual(
        delayMs < QUIET_MS ? answered : [[QUIET_MS, reading], ...answered],
      );
      expect(pendingOf(h).state).toBe('reading');
      call.expectNothing('words over the reading');

      // A 1 before the gate arms.
      await player.startPlaying({ pass, sentences: 1 });
      await player.cutWithKey('1', { pass });
      expect(h.fresh(), 'a 1 over the reading').toEqual([NOT_CONFIRMED[subject], reading]);
      call.expectNothing('a 1 over the reading');

      await hearOut(call);
      await expectArming(call);
      call.expectNothing('the end of the reading');
      await press(call, '1');
      await press(call, '1');
      await h.settle(TURN_MS);
      call.expectOnce();
      expect(h.said(), 'in the whole call').not.toContain(ONE_MOMENT);
    },
  );

  it.each(EACH_WAIT)(
    '[T06] [T12] asked after the reading of $what was heard and answered $speed: no "One moment." is said, the reading comes again right after the answer, and one fresh 1 after it $once',
    async ({ subject, delayMs }) => {
      const call = await waitingFor(subject);
      const { h, model, reading } = call;
      await hearOut(call);
      await expectArming(call);
      model.answer(TOTAL, theTotal(delayMs));
      await call.player.speak(TOTAL, { pass: call.pass });
      expect(await watch(call, TURN_MS), 'everything said, and when').toEqual([
        [delayMs, TOTAL_1140],
        [delayMs, reading],
      ]);
      call.expectNothing('the question');
      await hearOut(call);
      await expectArming(call);
      call.expectNothing('the end of the new reading');
      await press(call, '1');
      await press(call, '1');
      await h.settle(TURN_MS);
      call.expectOnce();
      expect(h.said(), 'in the whole call').not.toContain(ONE_MOMENT);
    },
  );

  it.each(SUBJECTS)(
    '[T06] [T12] a 1 after the bound, while a question asked after the reading of $what is still open, does nothing, is told so and brings the reading again, with no "One moment." before or after it; one fresh 1 after that reading $once',
    async ({ subject }) => {
      const call = await waitingFor(subject);
      const { h, model, reading } = call;
      await hearOut(call);
      await expectArming(call);
      model.answer(TOTAL, theTotal(SLOW_MS));
      expect(await ask(call, TOTAL)).toEqual([]);
      expect(await after(call, WAITING_LINE_AFTER_MS + 100), 'past the bound').toEqual([]);
      const told = await press(call, '1');
      call.expectNothing('the held 1');
      told.push(...(await after(call, TURN_MS)));
      expect(told, 'what the held 1 gets, and nothing after it').toEqual([
        NOT_COUNTED[subject],
        reading,
      ]);
      await hearOut(call);
      await expectArming(call);
      call.expectNothing('the held 1, once the new reading was heard');
      await press(call, '1');
      await press(call, '1');
      await h.settle(TURN_MS);
      call.expectOnce();
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A slow question whose answer is a request
 * ------------------------------------------------------------------------------------------ */

describe('[T06] [T12] a slow question whose answer is a request', () => {
  /** "One moment." was sent; the readback comes `delayMs` after the words. */
  async function slowRequest(delayMs: number): Promise<Call & { readonly mark: number }> {
    const call = await openCall({ env: { MODEL_TIMEOUT_MS: '6000' } });
    call.model.answer(
      MAKE_COFFEE_ONE,
      aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 }), {
        delayMs,
      }),
    );
    const mark = call.h.fakes.calls.length;
    await askAndWait(call, MAKE_COFFEE_ONE);
    return { ...call, mark };
  }

  /** The line is playing and the readback has joined it. */
  async function joined(): Promise<Call & { readonly mark: number }> {
    const call = await slowRequest(SLOW_MS);
    await call.player.startPlaying({ pass: call.pass });
    const left = SLOW_MS - WAITING_LINE_AFTER_MS - SPEECH_SPACING_MS.opening;
    expect(await after(call, left - 1), 'just before the answer').toEqual([]);
    expect(await after(call, 1), 'the readback').toEqual([COFFEE_READBACK]);
    return call;
  }

  it('[T06] [T12] "One moment." is played in a stretch of its own, then the readback: one fresh 1 after it sends exactly one request', async () => {
    const call = await slowRequest(5_000);
    await hearOut(call);
    const played = SPEECH_SPACING_MS.opening + SPEECH_SPACING_MS.sentence;
    expect(await after(call, 5_000 - WAITING_LINE_AFTER_MS - played)).toEqual([COFFEE_READBACK]);
    await hearOut(call);
    await expectArming(call);
    await expectOneSend(call, call.mark);
  });

  it('[T06] [T12] "One moment." and the readback are played in one stretch: the gate arms after its end, and one fresh 1 sends exactly one request', async () => {
    const call = await joined();
    await hearOut(call);
    await expectArming(call);
    await expectOneSend(call, call.mark);
  });

  it('[T06] [T12] the caller’s voice cuts that one stretch off: nothing is sent, "One moment." does not come back, the readback is read again once, and one fresh 1 after it sends exactly one request', async () => {
    const call = await joined();
    const { h, player, pass, mark } = call;
    await player.cutByVoice(HELLO, { pass });
    expect(h.fresh()).toEqual([CANNOT_HELP_WHILE_READING, COFFEE_READBACK]);
    expectNothingSent(h, mark, 'the words over it');
    expect(await after(call, HOLD_WAIT_MS), 'not once more by itself').toEqual([]);
    await hearOut(call);
    await expectArming(call);
    await expectOneSend(call, mark);
  });

  it.each(['before-stop', 'after-stop', 'after-interrupt'] as const)(
    '[T06] [T12] a 1 cuts that one stretch off, answered %s: nothing is sent, the readback is read again once without "One moment.", and one fresh 1 after it sends exactly one request',
    async (answered) => {
      const call = await joined();
      const { h, player, pass, mark } = call;
      await player.cutWithKey('1', { pass, answered });
      expect(h.fresh()).toEqual([NOT_CONFIRMED.draft, COFFEE_READBACK]);
      expectNothingSent(h, mark, 'the 1 over it');
      expect(await after(call, HOLD_WAIT_MS)).toEqual([]);
      await hearOut(call);
      await expectArming(call);
      await expectOneSend(call, mark);
    },
  );

  it('[T06] [T12] a 1 over "One moment." alone sends nothing and gives the question up; the request asked for again is read back, and one fresh 1 after it sends exactly one request', async () => {
    const call = await slowRequest(SLOW_MS);
    const { h, model, player, pass, mark } = call;
    await player.startPlaying({ pass });
    await player.cutWithKey('1', { pass });
    expect(h.fresh()).toEqual([NOTHING_HERE]);
    expect(await after(call, TURN_MS), 'nothing comes of the question').toEqual([]);
    expect(h.callSession.gate.pending()).toBeNull();
    expectNothingSent(h, mark, 'the 1');
    await hearOut(call);

    model.answer(MAKE_COFFEE_ONE, setTo('instant coffee', 1));
    expect(await ask(call, MAKE_COFFEE_ONE)).toEqual([COFFEE_READBACK]);
    await hearOut(call);
    await expectArming(call);
    await expectOneSend(call, mark);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * When "One moment." is said, and when not
 * ------------------------------------------------------------------------------------------ */

describe('[T12] "One moment." for a slow question', () => {
  it('[T12] is said at the bound and not before, once, then the answer; and once more for a second slow question', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    for (const time of ['first', 'second']) {
      await askAndWait(call, TOTAL);
      const left = SLOW_MS - WAITING_LINE_AFTER_MS;
      expect(await after(call, left - 1), `the ${time} question`).toEqual([]);
      expect(await after(call, 1), `the ${time} answer`).toEqual([TOTAL_1140]);
      expect(await after(call, TURN_MS), `after the ${time} answer`).toEqual([]);
      await hearOut(call);
    }
  });

  it('[T12] is not said for a question answered just before the bound', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(JUST_BEFORE_MS));
    expect(await ask(call, TOTAL)).toEqual([]);
    expect(await after(call, JUST_BEFORE_MS)).toEqual([TOTAL_1140]);
    expect(await after(call, TURN_MS)).toEqual([]);
  });

  it.each([0, 1_000, JUST_BEFORE_MS])(
    '[T12] is not said once a key was pressed %i ms after the question: only the key is answered',
    async (ms) => {
      const call = await openCall();
      call.model.answer(TEA_PRICE, priceOf('tea', SLOW_MS));
      expect(await ask(call, TEA_PRICE)).toEqual([]);
      expect(await after(call, ms)).toEqual([]);
      expect(await press(call, '3')).toEqual([TOTAL_1140]);
      expect(await after(call, TURN_MS)).toEqual([]);
    },
  );

  it('[T12] is not said once speech was paused', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    expect(await ask(call, TOTAL)).toEqual([]);
    expect(await after(call, 1_000)).toEqual([]);
    const paused = await press(call, '*');
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatch(/^Speech is paused\./);
    expect(await after(call, TURN_MS)).toEqual([]);
  });

  it('[T12] is said for the newest question only, at its own bound', async () => {
    const call = await openCall();
    call.model.answer(TEA_PRICE, priceOf('tea', 2_900));
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    expect(await ask(call, TEA_PRICE)).toEqual([]);
    expect(await after(call, 600)).toEqual([]);
    await askAndWait(call, TOTAL);
    expect(await after(call, SLOW_MS - WAITING_LINE_AFTER_MS)).toEqual([TOTAL_1140]);
    expect(await after(call, TURN_MS)).toEqual([]);
  });

  it('[T12] is not said once the platform has reported an interruption: when no words follow, the caller is asked once, about 5 seconds later, to say it again', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    expect(await ask(call, TOTAL)).toEqual([]);
    expect(await after(call, 1_000)).toEqual([]);
    call.h.interrupt();
    expect(await after(call, 4_000), 'the words can still come').toEqual([]);
    expect(await after(call, 2_000)).toEqual(['I did not catch that. Please say it again.']);
    expect(await after(call, TURN_MS), 'once').toEqual([]);
  });

  it('[T12] is not said once the call has ended', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    expect(await ask(call, TOTAL)).toEqual([]);
    expect(await after(call, 1_000)).toEqual([]);
    call.h.hangUp();
    expect(await after(call, TURN_MS)).toEqual([]);
  });

  it('[T12] is not said once the lane has ended: only the line for that is said', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    expect(await ask(call, TOTAL)).toEqual([]);
    expect(await after(call, 1_000)).toEqual([]);
    call.h.fakes.pairing.endLink('laneReset');
    const said = await after(call, TURN_MS);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^The cashier reset this checkout, so this call will end now\./);
  });

  it('[T12][T13] is not said for a question given up because the bill cannot be checked any more: only the notice for that is said', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    expect(await ask(call, TOTAL)).toEqual([]);
    expect(await after(call, 1_000)).toEqual([]);
    call.h.fakes.register.setAvailability('stale');
    await call.h.settle();
    expect(await watch(call, TURN_MS)).toEqual([[0, FEED_LOSS]]);
  });

  it('[T12] is never what 7 or a spoken repeat says: both say what was said before the question, from the bill as it is', async () => {
    const call = await openCall();
    const { h, model } = call;
    model.answer(TEA_PRICE, priceOf('tea', SLOW_MS));
    model.answer(SAY_AGAIN, replyWith({ kind: 'repeat' }));
    expect(await press(call, '3')).toEqual([TOTAL_1140]);
    await hearOut(call);
    await h.settle(TURN_MS);
    await askAndWait(call, TEA_PRICE);
    expect(await press(call, '7'), '7').toEqual([TOTAL_1140]);
    expect(await after(call, TURN_MS), 'the question was given up').toEqual([]);
    await hearOut(call);

    await askAndWait(call, TEA_PRICE);
    expect(await ask(call, SAY_AGAIN), 'a spoken repeat').toEqual([TOTAL_1140]);
    expect(await after(call, TURN_MS)).toEqual([]);
  });

  it('[T12] once the answer has come, 7 says the answer', async () => {
    const call = await openCall();
    call.model.answer(TEA_PRICE, priceOf('tea', SLOW_MS));
    await askAndWait(call, TEA_PRICE);
    const [answer] = await after(call, SLOW_MS - WAITING_LINE_AFTER_MS);
    expect(answer).toBe(priceNow(call, 'TEA'));
    await hearOut(call);
    expect(await press(call, '7')).toEqual([answer]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A line lost before any of it was heard
 * ------------------------------------------------------------------------------------------ */

/** The price of the item on its line, answered after `delayMs`. */
function priceOf(item: string, delayMs = 0): ModelReply {
  return aboutItem(item, (ref) => ({ kind: 'query', field: 'linePrice', ref }), { delayMs });
}

/** The answer to that question, as the query template words it from the bill now. */
function priceNow({ h }: Call, sku: 'TEA' | 'RIC'): string {
  return queryAnswer(h.fakes.query.view(), {
    field: 'linePrice',
    lineId: lineOf(h, sku).lineId,
  });
}

/**
 * The caller's voice cuts off everything unheard, as the platform reports it, and the words follow
 * after 0.8 seconds. `between` runs as the caller begins to speak. Gives what is said until the call
 * has long been silent.
 */
async function cutOff(call: Call, words: string, between?: () => void): Promise<string[]> {
  return (await cutOffTimed(call, words, between)).map(([, line]) => line);
}

/** The same, with when each line is said: in milliseconds after the words, 0 for before them too. */
async function cutOffTimed(call: Call, words: string, between?: () => void): Promise<Said[]> {
  const { h, player } = call;
  await player.cutByVoice(words, {
    pass: async (ms) => {
      if (ms === SPEECH_SPACING_MS.callerSpeech) between?.();
      await h.settle(ms);
    },
  });
  return watch(call, TURN_MS);
}

/** The ways the new words can be nothing new, answered at once, and the line each gets. */
const NOTHING_NEW = [
  { what: 'the refusal of an unsupported request', reply: () => UNSUPPORTED, own: CANNOT_HELP },
  {
    what: 'the recovery prompt when the model fails',
    reply: ({ h }: Call) => modelFails(h, 'is unavailable'),
    own: RECOVERY_WITH_NOTHING_PENDING,
  },
  { what: 'a question back with no item to offer', reply: () => CLARIFY, own: WHICH_ITEM },
] as const;

/** A request for one packet of coffee was sent, and everything said until then was heard. */
async function requestSent(): Promise<Call & { readonly request: Request }> {
  const call = await openCall();
  const { h, model, player, pass } = call;
  model.answer(MAKE_COFFEE_ONE, setTo('instant coffee', 1));
  expect(await ask(call, MAKE_COFFEE_ONE)).toEqual([COFFEE_READBACK]);
  await hearOut(call);
  await expectArming(call);
  await press(call, '1');
  await player.playOut({ pass });
  await h.settle(TURN_MS);
  if (player.unheard().length > 0) await player.playOut({ pass });
  h.fresh();
  const request = h.fakes.request.open();
  if (request === null) throw new Error('No request is open.');
  return { ...call, request };
}

/** The cashier declines the request. */
function decline({ h, request }: Call & { readonly request: Request }): void {
  h.fakes.requests.update(request.requestId, { status: 'DECLINED', decision: 'declined' });
}

/** The cashier approves the request and the register makes the change; the outcome is said. */
async function verify({ h, request }: Call & { readonly request: Request }): Promise<void> {
  approve(h);
  const line = h.fakes.register.setQuantity('COF-I', 1);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('The bill cannot be read.');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: line.version,
      quantity: 1,
      discountPaise: 0,
    },
  });
  await h.settle(h.config.timing.coalesceMs);
}

describe('[T12] an answer or a failure line cut off by the caller’s voice before any of it was heard', () => {
  it.each(NOTHING_NEW)(
    '[T12] the answer comes back first, once, worded from the bill as it then is, and then comes $what',
    async ({ reply, own }) => {
      const call = await openCall();
      call.model.answer(HELLO, reply(call));
      expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
      const said = await cutOff(call, HELLO, () => {
        call.h.fakes.register.setQuantity('COF-I', 1);
      });
      expect(said).toEqual([TOTAL_900, own]);
    },
  );

  it('[T12] a price comes back with the discount it has by then', async () => {
    const call = await openCall();
    call.model.answer(RICE_PRICE, priceOf('rice'));
    const before = priceNow(call, 'RIC');
    expect(await ask(call, RICE_PRICE)).toEqual([before]);
    const said = await cutOff(call, HELLO, () => {
      call.h.fakes.register.setDiscount('RIC', 4_000);
    });
    const now = priceNow(call, 'RIC');
    expect(now, 'the price has changed').not.toBe(before);
    expect(said).toEqual([now, CANNOT_HELP]);
  });

  it.each([HELLO, TEA_PRICE])(
    '[T12] when the model runs out of time for the new words "%s", "One moment." is said for them at the bound, and at the time limit the answer comes back and the recovery prompt of a first failure follows it',
    async (words) => {
      const call = await openCall();
      call.model.answer(words, modelFails(call.h, 'times out'));
      expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
      const limit = call.h.config.timing.modelTimeoutMs;
      expect(await cutOffTimed(call, words)).toEqual([
        [WAITING_LINE_AFTER_MS, ONE_MOMENT],
        [limit, TOTAL_1140],
        [limit, RECOVERY_WITH_NOTHING_PENDING],
      ]);
    },
  );

  it('[T12] when the bill changes and the new words are only given up at the time limit, the caller hears the answer from the changed bill once, not twice, and then the recovery prompt', async () => {
    const call = await openCall();
    const { h, model } = call;
    model.answer(HELLO, modelFails(h, 'times out'));
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    const said = await cutOffTimed(call, HELLO, () => {
      h.fakes.register.setQuantity('COF-I', 1);
    });
    // The correction of the total comes as the quiet window ends, and drops the lost total.
    expect(said).toEqual([
      [WAITING_LINE_AFTER_MS, ONE_MOMENT],
      [QUIET_MS, TOTAL_900],
      [h.config.timing.modelTimeoutMs, RECOVERY_WITH_NOTHING_PENDING],
    ]);
  });

  it('[T12] with the bill as it was, the same answer comes back once, and 7 then says what it says on a call that lost nothing', async () => {
    const plain = await openCall();
    expect(await ask(plain, TOTAL)).toEqual([TOTAL_1140]);
    await hearOut(plain);
    expect(await ask(plain, HELLO)).toEqual([CANNOT_HELP]);
    await hearOut(plain);
    const repeated = await press(plain, '7');
    expect(repeated).toHaveLength(1);

    const call = await openCall();
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    expect(await cutOff(call, HELLO)).toEqual([TOTAL_1140, CANNOT_HELP]);
    await hearOut(call);
    expect(await press(call, '7')).toEqual(repeated);
  });

  it('[T12] a failure line comes back too, before another line for the new words', async () => {
    const call = await openCall();
    const { h, model } = call;
    model.answer(RICE_PRICE, modelFails(h, 'is unavailable'));
    expect(await ask(call, RICE_PRICE)).toEqual([RECOVERY_WITH_NOTHING_PENDING]);
    expect(await cutOff(call, HELLO)).toEqual([RECOVERY_WITH_NOTHING_PENDING, CANNOT_HELP_AGAIN]);
  });

  it('[T12] a failure line that the new words get too is said once, not twice', async () => {
    for (const how of ['is unavailable', 'times out'] as const) {
      const call = await openCall();
      const { h, model } = call;
      model.answer(RICE_PRICE, modelFails(h, 'is unavailable'));
      model.answer(HELLO, modelFails(h, how));
      expect(await ask(call, RICE_PRICE)).toEqual([RECOVERY_WITH_NOTHING_PENDING]);
      expect(await cutOffTimed(call, HELLO), `the model ${how}`).toEqual(
        how === 'times out'
          ? [
              [WAITING_LINE_AFTER_MS, ONE_MOMENT],
              [h.config.timing.modelTimeoutMs, RECOVERY_SECOND_IN_A_ROW],
            ]
          : [[0, RECOVERY_SECOND_IN_A_ROW]],
      );
    }
    const refused = await openCall();
    expect(await ask(refused, HELLO)).toEqual([CANNOT_HELP]);
    // The second failure in a row: its own form of the line, and the lost one does not come as well.
    expect(await cutOff(refused, HELLO), 'a refusal').toEqual([CANNOT_HELP_AGAIN]);
  });

  it('[T12] lost together with "One moment.", the answer comes back without it', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(WAITING_LINE_AFTER_MS + 100));
    await askAndWait(call, TOTAL);
    expect(await after(call, 100)).toEqual([TOTAL_1140]);
    expect(await cutOff(call, HELLO)).toEqual([TOTAL_1140, CANNOT_HELP]);
  });

  it('[T12] a lost question back is never said again: the new words get their own line alone', async () => {
    const call = await openCall();
    call.model.answer(THE_COFFEE, CLARIFY);
    expect(await ask(call, THE_COFFEE)).toEqual([DO_YOU_MEAN_COFFEE]);
    expect(await cutOff(call, HELLO)).toEqual([CANNOT_HELP]);
  });

  it('[T12] an outcome said since the answer was sent drops it: the outcome is said once, then the line for the new words alone', async () => {
    const call = await requestSent();
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    const said = await cutOff(call, HELLO, () => {
      decline(call);
    });
    expect(said).toEqual([DECLINED, CANNOT_HELP]);
  });

  it('[T12] a line that is no longer true is not said again: that a request is open comes back while it is, and not once the cashier has declined it', async () => {
    const TEA = 'Take the tea off.';
    for (const declined of [false, true]) {
      const call = await requestSent();
      call.model.answer(TEA, removal('tea'));
      expect(await ask(call, TEA)).toEqual([REQUEST_OPEN]);
      const said = await cutOff(call, HELLO, () => {
        if (declined) decline(call);
      });
      expect(said, declined ? 'declined in between' : 'still open').toEqual([
        declined ? DECLINED : REQUEST_OPEN,
        declined ? CANNOT_HELP : CANNOT_HELP_REQUEST_OPEN,
      ]);
    }
  });

  it('[T12] an outcome lost together with the status of the same request is said first and once, the status does not repeat its words, and the line for the new words follows', async () => {
    const call = await requestSent();
    call.model.answer(WHAT_STATUS, replyWith({ kind: 'query', field: 'status' }));
    decline(call);
    await call.h.settle();
    expect(call.h.fresh(), 'the outcome').toEqual([DECLINED]);
    const [status, ...more] = await ask(call, WHAT_STATUS);
    expect(status).toBe(DECLINED);
    expect(more).toEqual([]);
    expect(await cutOff(call, HELLO)).toEqual([DECLINED, CANNOT_HELP]);
  });

  it('[T12] an outcome lost together with the total comes back at the next pause: the lost total is said before it, and is dropped when the new words are still being worked out by then', async () => {
    for (const how of ['at once', 'at the time limit'] as const) {
      const call = await requestSent();
      const { h, model } = call;
      if (how === 'at the time limit') model.answer(HELLO, modelFails(h, 'times out'));
      await verify(call);
      expect(h.fresh(), 'the outcome').toEqual([ONE_PACKET_NOW]);
      expect(await ask(call, TOTAL)).toEqual([TOTAL_900]);
      expect(await cutOffTimed(call, HELLO), `the new words are answered ${how}`).toEqual(
        how === 'at once'
          ? [
              [0, TOTAL_900],
              [0, CANNOT_HELP],
              [QUIET_MS, ONE_PACKET_NOW],
            ]
          : [
              // Both are due at once, and an outcome goes before every other line but a safety line.
              [QUIET_MS, ONE_PACKET_NOW],
              [WAITING_LINE_AFTER_MS, ONE_MOMENT],
              [h.config.timing.modelTimeoutMs, RECOVERY_WITH_NOTHING_PENDING],
            ],
      );
    }
  });

  it('[T12][T13] the feed-loss notice said since the answer was sent drops it, also when the bill can be read again by then', async () => {
    for (const back of [false, true]) {
      const call = await openCall();
      const { register } = call.h.fakes;
      expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
      await call.player.cutByVoice(HELLO, {
        pass: async (ms) => {
          if (ms !== SPEECH_SPACING_MS.callerSpeech) return call.h.settle(ms);
          register.setAvailability('stale');
          await call.h.settle(ms / 2);
          if (back) register.setAvailability(null);
          await call.h.settle(ms / 2);
        },
      });
      const said = [...call.h.fresh(), ...(await after(call, TURN_MS))];
      expect(said, back ? 'readable again' : 'still stale').toEqual([
        FEED_LOSS,
        back ? CANNOT_HELP : CANNOT_HELP_UNCHECKED,
      ]);
    }
  });

  it('[T12] an alert about something else drops nothing, and an alert that states the fact of the lost answer drops it', async () => {
    const cases: readonly (readonly [string, 'RIC' | 'COF-I', boolean])[] = [
      ['rice', 'RIC', true],
      ['instant coffee', 'COF-I', false],
    ];
    for (const [item, sku, comesBack] of cases) {
      const call = await openCall({ readsNothing: true });
      const { h, model } = call;
      const limit = h.config.timing.modelTimeoutMs;
      model.answer(
        FOLLOW,
        aboutItem('instant coffee', (ref) => ({ kind: 'watch', ref })),
      );
      const howMany = `How many packets of ${item} are there?`;
      model.answer(
        howMany,
        aboutItem(item, (ref) => ({ kind: 'query', field: 'quantity', ref })),
      );
      model.answer(HELLO, modelFails(h, 'times out'));
      expect(await ask(call, FOLLOW)).toHaveLength(1);
      await hearOut(call);
      const answer = queryAnswer(h.fakes.query.view(), {
        field: 'quantity',
        lineId: lineOf(h, sku).lineId,
      });
      expect(await ask(call, howMany)).toEqual([answer]);
      const said = await cutOffTimed(call, HELLO, () => {
        h.fakes.register.setQuantity('COF-I', 1);
      });
      expect(said, `the quantity of ${item}`).toEqual([
        [WAITING_LINE_AFTER_MS, ONE_MOMENT],
        [QUIET_MS, ONE_PACKET_ALERT],
        ...(comesBack ? [[limit, answer]] : []),
        [limit, RECOVERY_WITH_NOTHING_PENDING],
      ]);
    }
  });

  it('[T12] "One moment." itself never comes back: the words that cut it off get their own line', async () => {
    const call = await openCall();
    call.model.answer(TOTAL, theTotal(SLOW_MS));
    await askAndWait(call, TOTAL);
    expect(await cutOff(call, HELLO)).toEqual([CANNOT_HELP]);
  });

  it('[T12] a line said again and lost again does not come back a second time', async () => {
    const call = await openCall();
    const { h, player, pass } = call;
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    await player.cutByVoice(HELLO, { pass });
    expect(h.fresh()).toEqual([TOTAL_1140, CANNOT_HELP]);
    expect(await cutOff(call, HELLO)).toEqual([CANNOT_HELP_AGAIN]);
  });

  it('[T12] a question back asked after the answer came back counts: the next one in a row leads to the keypad', async () => {
    const call = await openCall();
    call.model.answer(HELLO, CLARIFY);
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    expect(await cutOff(call, HELLO), 'the first question back').toEqual([TOTAL_1140, WHICH_ITEM]);
    await hearOut(call);
    expect(await ask(call, HELLO), 'the second in a row').toEqual([KEYPAD_WITH_NOTHING_PENDING]);
  });

  it('[T12] it does not come back after a new question, a request, or a question back that offers an item: only that is said', async () => {
    const cases: readonly (readonly [string, ModelReply, (call: Call) => string])[] = [
      [RICE_PRICE, priceOf('rice'), (call) => priceNow(call, 'RIC')],
      [MAKE_COFFEE_ONE, setTo('instant coffee', 1), () => COFFEE_READBACK],
      [THE_COFFEE, CLARIFY, () => DO_YOU_MEAN_COFFEE],
    ];
    for (const [words, reply, expected] of cases) {
      const call = await openCall();
      call.model.answer(words, reply);
      expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
      expect(await cutOff(call, words), words).toEqual([expected(call)]);

      // It was dropped for good.
      await call.player.playOut({ pass: call.pass });
      call.h.callSession.gate.end('cancelled');
      await call.h.settle(TURN_MS);
      call.h.fresh();
      expect(await ask(call, HELLO), `after "${words}"`).toEqual([CANNOT_HELP]);
    }
  });

  it('[T12] it does not come back after a key: the key drops it', async () => {
    const call = await openCall();
    const { h, model } = call;
    model.answer(RICE_PRICE, priceOf('rice'));
    expect(await ask(call, RICE_PRICE)).toEqual([priceNow(call, 'RIC')]);
    const said = await cutOff(call, HELLO, () => {
      h.press('3');
    });
    expect(said).toEqual([TOTAL_1140, CANNOT_HELP]);
  });

  it.each([
    { event: 'speech began', frame: relayFrame('callSpeaking', { state: 'on' }) },
    { event: 'speech stopped', frame: relayFrame('callSpeaking', { state: 'off' }) },
    {
      event: 'a piece was played',
      frame: relayFrame('speechPlayed', { text: 'Your current total' }),
    },
  ])(
    '[T12] it does not come back when the platform reported after it that $event',
    async ({ frame }) => {
      const call = await openCall();
      expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
      send(call.h, frame);
      expect(await cutOff(call, HELLO)).toEqual([CANNOT_HELP]);
    },
  );

  it('[T12] it does not come back when it had begun to play, or had joined "One moment." while that played', async () => {
    const begun = await openCall();
    expect(await ask(begun, TOTAL)).toEqual([TOTAL_1140]);
    await begun.player.startPlaying({ pass: begun.pass });
    expect(await cutOff(begun, HELLO)).toEqual([CANNOT_HELP]);

    const joined = await openCall();
    joined.model.answer(TOTAL, theTotal(SLOW_MS));
    await askAndWait(joined, TOTAL);
    await joined.player.startPlaying({ pass: joined.pass });
    expect(await after(joined, SLOW_MS - WAITING_LINE_AFTER_MS)).toEqual([TOTAL_1140]);
    expect(await cutOff(joined, HELLO)).toEqual([CANNOT_HELP]);
  });

  it('[T12] it does not come back on a call that has reported no speech yet', async () => {
    const call = await openCall({ silentPlatform: true });
    // The first words come late enough after the bill, so that the next, right after them, are new too.
    await call.pass(waitToSpeakMs(TOTAL));
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    expect(await cutOff(call, HELLO)).toEqual([CANNOT_HELP]);
  });

  it('[T12] it does not come back when the platform reported no interruption', async () => {
    const call = await openCall();
    expect(await ask(call, TOTAL)).toEqual([TOTAL_1140]);
    expect(await ask(call, HELLO)).toEqual([CANNOT_HELP]);
    expect(await after(call, TURN_MS)).toEqual([]);
  });

  it.each(SUBJECTS)(
    '[T06] [T12] it does not come back while $what waits: the new words get their own line and then the reading, and one fresh 1 after it $once',
    async ({ subject }) => {
      const call = await waitingFor(subject);
      const { h, reading } = call;
      await hearOut(call);
      await expectArming(call);
      expect(await ask(call, TOTAL)).toEqual([TOTAL_1140, reading]);
      expect(await cutOff(call, HELLO)).toEqual([CANNOT_HELP_WHILE_READING, reading]);
      call.expectNothing('the words');
      await hearOut(call);
      await h.settle(GUARD_MS);
      expect(pendingOf(h).state).toBe('armed');
      await press(call, '1');
      await h.settle(TURN_MS);
      call.expectOnce();
    },
  );

  it.each(SUBJECTS)(
    '[T06] [T12] the reading of $what, lost in the same way, is read again by the gate alone, once, and not in place of the line for the words',
    async ({ subject }) => {
      const call = await waitingFor(subject);
      const { h, reading } = call;
      const [first, ...rest] = await cutOff(call, HELLO);
      expect(first?.startsWith("I can't help with that."), first).toBe(true);
      expect(first).not.toMatch(OFFERS_ONE);
      expect(rest).toEqual([reading]);
      call.expectNothing('the words');
      await hearOut(call);
      await expectArming(call);
      await press(call, '1');
      await h.settle(TURN_MS);
      call.expectOnce();
    },
  );

  it('[T06] [T12] a readback lost just as its request times out does not come back: nothing said after that offers 1, and a 1 sends nothing', async () => {
    const call = await openCall();
    const { h, model, player, pass } = call;
    model.answer(REMOVE_TEA, removal('tea'));
    const mark = h.fakes.calls.length;
    const asked = h.scheduler.now() + SPEECH_SPACING_MS.callerSpeech + SPEECH_SPACING_MS.together;
    expect(await ask(call, REMOVE_TEA)).toHaveLength(1);
    await hearOut(call);
    const expiresAt = pendingOf(h).expiresAt;
    expect(expiresAt, 'a request lives for 45 seconds').toBe(asked + 45_000);
    await h.settle(expiresAt - h.scheduler.now() - 100);
    expect(h.fresh(), 'the caller was silent').toEqual(['Please say yes or no.']);
    const [reading] = await press(call, '7');
    expect(reading).toBe(
      'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    );
    const said = await cutOff(call, HELLO);
    expect(h.callSession.gate.pending(), 'the request has timed out').toBeNull();
    for (const line of said) expect(line).not.toMatch(OFFERS_ONE);
    await player.playOut({ pass });
    await press(call, '1');
    await h.settle(TURN_MS);
    expectNothingSent(h, mark, 'a 1 after it');
  });
});
