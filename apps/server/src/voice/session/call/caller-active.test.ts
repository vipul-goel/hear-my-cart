import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  VersionSchema,
  type Version,
} from '@hear-my-cart/contracts';
import type { Clock } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage, RelayCallMessage } from '../../twilio/types.js';
import {
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import {
  REPLAY_HOLD_LIMIT_MS,
  SPEAKING_AT_MOST_MS,
  type CallFlow,
  type CallSession,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SpeechTurn,
} from '../types.js';
import { createCallSession } from './call-session.js';

/*
 * The bare fact that the caller is active, as the call session tells its flow (`callerActive`).
 *
 * The flow hears of most of what a caller does already: a final prompt as `speech`, a key as `key`
 * or `gateKey`, a completed entry as `digitsCollected`. The fact is told for the rest: a partial
 * prompt, a final prompt dropped while speech interpretation is paused, an `interrupt` message, a
 * key that a digit entry took without completing, a key the consent gate failed on, and an `info`
 * message named `clientSpeaking`. It carries nothing but the flow's view of the session, and it
 * changes nothing else: not the gate, not the turns, not the log. In the queue `clientSpeaking` changes
 * nothing but the time of an alert, and of an outcome that was cut off.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const COALESCE_MS = 750;
const DRAFT_LIFE_MS = 45_000;

const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';

/** What the caller says in these tests. No log line, flow argument or message may hold a word of it. */
const WORDS = 'marmalade and gherkins';
const WORD = /marmalade|gherkins/i;

/** The steps by which a flow hears that the caller did something. */
const CALLER_STEPS: readonly string[] = [
  'speech',
  'key',
  'gateKey',
  'digitsCollected',
  'callerActive',
];

/* ------------------------------------------------------------------------------------------ *
 * Harness
 * ------------------------------------------------------------------------------------------ */

/** Every line capture a harness made during the running test: none may hold a key or a word. */
const capturesOfThisTest: LineCapture[] = [];

function expectCleanLog(capture: LineCapture): void {
  const text = capture.textWithoutLoggerNumbers();
  expect(text, 'a log line holds a keypad character').not.toMatch(KEYPAD_CHARACTER);
  expect(text, 'a log line holds a word of the caller').not.toMatch(WORD);
  expect(joinSeparatedDigits(capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
}

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) expectCleanLog(capture);
});

type FlowStep = Exclude<keyof CallFlow, 'prompts'>;

/** One call of the flow: the method and every argument it was given. */
interface FlowCall {
  readonly step: FlowStep;
  readonly args: readonly unknown[];
  /** The step and its arguments as text, as they stood then, the view of the session left out. */
  readonly told: string;
}

interface Sent {
  readonly at: number;
  readonly message: OutboundRelayMessage;
}

interface HarnessOptions {
  /** False gives a flow without `callerActive`. Default: true. */
  readonly active?: boolean;
  /** False gives a flow without `gateKey`. Default: true. */
  readonly reportKeys?: boolean;
  /** True gives a flow that also takes `digitsRestarted`. Default: false. */
  readonly restarts?: boolean;
  readonly start?: boolean;
  readonly tracker?: PlaybackTracker;
}

interface Harness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  readonly scripted: ScriptedPlaybackTracker;
  readonly capture: LineCapture;
  readonly sent: readonly Sent[];
  readonly calls: readonly FlowCall[];
  /** What the flow does besides recording a call. Set by each test. */
  readonly on: Partial<Record<FlowStep, (session: FlowSession, first: unknown) => void>>;
  /** Runs at each reading of the clock, while set. One that throws makes the gate fail on a key. */
  readonly clockHook: { current: (() => void) | null };
  version: Version;
  /** The deepest the flow was ever entered: 1 means never while already running. */
  maxDepth(): number;
  steps(): FlowStep[];
  /** The steps since the previous call of `fresh`. */
  fresh(): FlowStep[];
  /** How often the flow was told that the caller is active. */
  facts(): number;
  tokens(): string[];
  /** The log lines, without the time the logger puts on each. */
  logged(): Record<string, unknown>[];
  deliver(wire: Record<string, unknown>): void;
  press(keys: string): void;
  /** An unfinished prompt, with this turn state or with none. */
  partial(turnState?: string): void;
  final(): void;
  interrupt(): void;
  clientSpeaking(value?: unknown): void;
  /** Opens a confirmation and lets its readback be sent. */
  open(): void;
  /** Declares the readback in flight finished. */
  finish(): void;
  /** Opens a confirmation, has its readback heard to the end and waits out the guard window. */
  arm(): void;
}

function harness(options: HarnessOptions = {}): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const scripted = createScriptedPlaybackTracker();
  const sent: Sent[] = [];
  const calls: FlowCall[] = [];
  const on: Harness['on'] = {};
  const clockHook: Harness['clockHook'] = { current: null };
  const clock: Clock = {
    now: () => {
      clockHook.current?.();
      return scheduler.now();
    },
  };
  let open = true;
  let depth = 0;
  let deepest = 0;
  let seen = 0;

  const enter = (step: FlowStep, args: readonly unknown[]): void => {
    depth += 1;
    deepest = Math.max(deepest, depth);
    try {
      calls.push({ step, args, told: `${step} ${JSON.stringify(args.slice(0, -1))}` });
      on[step]?.(args.at(-1) as FlowSession, args[0]);
    } finally {
      depth -= 1;
    }
  };

  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => 'I could not confirm that the message finished playing.',
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'The message was interrupted three times, so nothing was sent.',
      feedLoss: () => 'There is a connection problem.',
    },
    started: (...args) => {
      enter('started', args);
    },
    key: (...args) => {
      enter('key', args);
    },
    digitsCollected: (...args) => {
      enter('digitsCollected', args);
    },
    digitsCleared: (...args) => {
      enter('digitsCleared', args);
    },
    speech: (...args) => {
      enter('speech', args);
    },
    consented: (...args) => {
      enter('consented', args);
    },
    confirmationEnded: (...args) => {
      enter('confirmationEnded', args);
    },
    ended: (...args) => {
      enter('ended', args);
    },
    ...(options.reportKeys === false
      ? {}
      : {
          gateKey: (...args: unknown[]) => {
            enter('gateKey', args);
          },
        }),
    ...(options.active === false
      ? {}
      : {
          callerActive: (...args: unknown[]) => {
            enter('callerActive', args);
          },
        }),
    ...(options.restarts === true
      ? {
          digitsRestarted: (...args: unknown[]) => {
            enter('digitsRestarted', args);
          },
        }
      : {}),
  };

  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: {
      get open(): boolean {
        return open;
      },
      send(message) {
        if (!open) return false;
        sent.push({ at: scheduler.now(), message });
        return true;
      },
      close() {
        open = false;
      },
    },
    messages: relayMessages,
    clock,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: COALESCE_MS },
    tracker: options.tracker ?? scripted,
    flow,
  });

  const h: Harness = {
    session,
    scheduler,
    scripted,
    capture,
    sent,
    calls,
    on,
    clockHook,
    version: VersionSchema.parse(5),
    maxDepth: () => deepest,
    steps: () => calls.map(({ step }) => step),
    fresh() {
      const recent = calls.slice(seen).map(({ step }) => step);
      seen = calls.length;
      return recent;
    },
    facts: () => calls.filter(({ step }) => step === 'callerActive').length,
    tokens: () => sent.flatMap(({ message }) => (message.type === 'text' ? [message.token] : [])),
    logged: () =>
      capture
        .records()
        .map((record) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== 'time'))),
    deliver(wire) {
      const message = relayMessages.parseInbound(JSON.stringify(wire));
      if (message.type === 'setup') throw new Error('not a call message');
      session.onMessage(message);
    },
    press(keys) {
      for (const key of keys) h.deliver({ type: 'dtmf', digit: key });
    },
    partial(turnState) {
      h.deliver({
        type: 'prompt',
        voicePrompt: WORDS,
        last: false,
        ...(turnState === undefined ? {} : { turnState }),
      });
    },
    final() {
      h.deliver({ type: 'prompt', voicePrompt: WORDS, last: true });
    },
    interrupt() {
      h.deliver({ type: 'interrupt', utteranceUntilInterrupt: WORDS });
    },
    clientSpeaking(value = 'on') {
      h.deliver({ type: 'info', name: 'clientSpeaking', value });
    },
    open() {
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
        targetVersion: VersionSchema.parse(5),
        currentTargetVersion: () => h.version,
        readback: () => READBACK,
        expiresAt: scheduler.now() + DRAFT_LIFE_MS,
      });
      scheduler.advanceBy(0);
    },
    finish() {
      scheduler.advanceBy(0);
      const id = session.gate.pending()?.utteranceId ?? null;
      if (id === null) throw new Error('no readback in flight');
      scripted.finish(id);
    },
    arm() {
      h.open();
      h.finish();
      scheduler.advanceBy(GUARD_MS);
      expect(session.gate.pending()?.state).toBe('armed');
    },
  };
  if (options.start !== false) session.start();
  return h;
}

/** The view of the session the flow was handed as the call started. */
function viewOf(h: Harness): unknown {
  const [first] = h.calls;
  if (first?.step !== 'started') throw new Error('the flow was not started');
  return first.args[0];
}

const nothing = (): void => undefined;

const pause = (h: Harness): void => {
  h.session.setPaused(true);
};

const CODE = { mode: 'codeDigits', length: 6, idleClearMs: 10_000 } as const;
const QUANTITY = { mode: 'quantityDigits', maxDigits: 2 } as const;

const enterCode =
  (digits = '') =>
  (h: Harness): void => {
    h.session.input.collect(CODE);
    h.press(digits);
  };
const enterQuantity =
  (digits = '') =>
  (h: Harness): void => {
    h.session.input.collect(QUANTITY);
    h.press(digits);
  };

/** Presses a key on which the gate fails: its clock throws while a confirmation is pending. */
function pressFailing(h: Harness, key: string): void {
  h.clockHook.current = () => {
    throw new Error('the clock failed');
  };
  h.press(key);
  h.clockHook.current = null;
}

/* ------------------------------------------------------------------------------------------ *
 * What is told, and what is not
 * ------------------------------------------------------------------------------------------ */

interface Input {
  readonly name: string;
  readonly first: (h: Harness) => void;
  readonly happens: (h: Harness) => void;
}

const TOLD: readonly Input[] = [
  { name: 'a partial prompt', first: nothing, happens: (h) => h.partial() },
  { name: 'a partial prompt while paused', first: pause, happens: (h) => h.partial() },
  ...['start', 'interim', 'end'].flatMap((turnState) => [
    {
      name: `a partial prompt with the turn state ${turnState}`,
      first: nothing,
      happens: (h: Harness) => h.partial(turnState),
    },
    {
      name: `a partial prompt with the turn state ${turnState} while paused`,
      first: pause,
      happens: (h: Harness) => h.partial(turnState),
    },
  ]),
  { name: 'a final prompt while paused', first: pause, happens: (h) => h.final() },
  { name: 'an interrupt message', first: nothing, happens: (h) => h.interrupt() },
  { name: 'an interrupt message while paused', first: pause, happens: (h) => h.interrupt() },
  { name: 'the first digit of a code', first: enterCode(), happens: (h) => h.press('4') },
  {
    name: 'the fifth digit of a code of six',
    first: enterCode('4815'),
    happens: (h) => h.press('1'),
  },
  { name: 'star that clears a partial code', first: enterCode('48'), happens: (h) => h.press('*') },
  { name: 'star in a code entry with no digit', first: enterCode(), happens: (h) => h.press('*') },
  { name: 'a digit of a quantity', first: enterQuantity(), happens: (h) => h.press('1') },
  {
    name: 'star that clears a quantity entry',
    first: enterQuantity('12'),
    happens: (h) => h.press('*'),
  },
  {
    name: 'a digit of a quantity while paused',
    first: (h) => {
      pause(h);
      enterQuantity()(h);
    },
    happens: (h) => h.press('1'),
  },
  {
    name: 'a key on which the consent gate fails',
    first: (h) => h.open(),
    happens: (h) => pressFailing(h, '1'),
  },
  { name: 'a clientSpeaking event', first: nothing, happens: (h) => h.clientSpeaking() },
  { name: 'a clientSpeaking event while paused', first: pause, happens: (h) => h.clientSpeaking() },
];

describe('[F06] call session: the flow is told that the caller is active', () => {
  it.each(TOLD)(
    '[F06] $name: told once and at once, by that call alone, with the view of the session as the only argument',
    ({ first, happens }) => {
      const h = harness();
      first(h);
      h.fresh();
      const before = h.facts();
      happens(h);
      expect(h.fresh()).toEqual(['callerActive']);
      const told = h.calls.at(-1);
      expect(told?.args).toHaveLength(1);
      expect(told?.args[0]).toBe(viewOf(h));
      expect(told?.args[0]).not.toBe(h.session);
      expect(Object.isFrozen(told?.args[0])).toBe(true);
      h.scheduler.advanceBy(60_000);
      expect(h.facts() - before, 'a minute later').toBe(1);
    },
  );

  it('[F06] a code of six digits: told for each of the first five, and the sixth hands the code over and tells nothing more', () => {
    const h = harness();
    enterCode()(h);
    h.fresh();
    for (const digit of '48151') {
      h.press(digit);
      expect(h.fresh()).toEqual(['callerActive']);
    }
    h.press('6');
    expect(h.fresh()).toEqual(['digitsCollected']);
    expect(h.calls.at(-1)?.args[0]).toEqual({ mode: 'codeDigits', digits: '481516' });
  });

  it('[F06] a quantity with more digits than the entry keeps: told for each of the forty, and the hash key hands it over and tells nothing more', () => {
    const h = harness();
    enterQuantity()(h);
    h.press('7'.repeat(40));
    expect(h.facts()).toBe(40);
    h.fresh();
    h.press('#');
    expect(h.fresh()).toEqual(['digitsCollected']);
  });

  it.each([
    { name: 'a code completed by its last digit', entry: CODE, digits: '48151', last: '6' },
    { name: 'a quantity completed by the hash key', entry: QUANTITY, digits: '12', last: '#' },
  ])(
    '[F06] $name, then a new entry: the completing key hands the entry over and tells nothing more, and the first digit of the new entry is told, whether the flow asks for it as it takes the entry or later',
    ({ entry, digits, last }) => {
      for (const next of [CODE, QUANTITY]) {
        for (const asked of ['as the entry is taken', 'later']) {
          const name = `${next.mode}, asked for ${asked}`;
          const h = harness();
          if (asked !== 'later') {
            h.on.digitsCollected = (session) => {
              session.input.collect(next);
            };
          }
          h.session.input.collect(entry);
          h.press(digits);
          h.fresh();
          h.press(last);
          expect(h.fresh(), `the completing key; ${name}`).toEqual(['digitsCollected']);
          if (asked === 'later') h.session.input.collect(next);
          h.press('3');
          expect(h.fresh(), `the first digit; ${name}`).toEqual(['callerActive']);
        }
      }
    },
  );

  it.each([['on'], ['off'], [7], [true], [null], [{ speaking: false }], [['off']], ['']])(
    '[F06] a clientSpeaking event with the value %j: told once, whatever the value',
    (value) => {
      const h = harness();
      h.fresh();
      h.clientSpeaking(value);
      expect(h.fresh()).toEqual(['callerActive']);
    },
  );

  it('[F06] a clientSpeaking event with no value, or with other fields beside its name: told once each', () => {
    const h = harness();
    h.fresh();
    h.deliver({ type: 'info', name: 'clientSpeaking' });
    expect(h.fresh()).toEqual(['callerActive']);
    h.deliver({ type: 'info', name: 'clientSpeaking', value: 'off', extra: WORDS });
    expect(h.fresh()).toEqual(['callerActive']);
  });

  it('[F06] the name of a clientSpeaking event is enough, and no getter among its other fields is run', () => {
    const h = harness();
    h.fresh();
    const read: string[] = [];
    const fields = Object.defineProperties(
      { name: 'clientSpeaking' },
      Object.fromEntries(
        ['value', 'extra'].map((field) => [
          field,
          {
            enumerable: true,
            get: () => {
              read.push(field);
              return 'off';
            },
          },
        ]),
      ),
    );
    h.session.onMessage({ type: 'info', fields });
    expect(h.fresh()).toEqual(['callerActive']);
    expect(read).toEqual([]);
  });
});

interface NotTold extends Input {
  /** What the flow hears instead. */
  readonly hears: readonly FlowStep[];
}

const NOT_TOLD: readonly NotTold[] = [
  { name: 'a final prompt', first: nothing, happens: (h) => h.final(), hears: ['speech'] },
  { name: 'a key', first: nothing, happens: (h) => h.press('3'), hears: ['key'] },
  { name: 'a key while paused', first: pause, happens: (h) => h.press('3'), hears: ['key'] },
  {
    name: 'the hash key in a code entry',
    first: enterCode('48'),
    happens: (h) => h.press('#'),
    hears: ['key'],
  },
  {
    name: 'the last digit of a code',
    first: enterCode('48151'),
    happens: (h) => h.press('6'),
    hears: ['digitsCollected'],
  },
  {
    name: 'the hash key that completes a quantity',
    first: enterQuantity('1'),
    happens: (h) => h.press('#'),
    hears: ['digitsCollected'],
  },
  {
    name: 'the hash key alone in a quantity entry',
    first: enterQuantity(),
    happens: (h) => h.press('#'),
    hears: ['digitsCollected'],
  },
  {
    name: 'star that the gate leaves to the flow',
    first: (h) => h.open(),
    happens: (h) => h.press('*'),
    hears: ['key'],
  },
  {
    name: 'a partial code cleared when idle',
    first: enterCode('48'),
    happens: (h) => h.scheduler.advanceBy(CODE.idleClearMs),
    hears: ['digitsCleared'],
  },
  {
    name: 'a platform error',
    first: nothing,
    happens: (h) => h.deliver({ type: 'error', description: WORDS }),
    hears: [],
  },
  {
    name: 'a message of an unknown type',
    first: nothing,
    happens: (h) => h.deliver({ type: 'tokensPlayed', value: 'x' }),
    hears: [],
  },
  {
    name: 'an unknown type named clientSpeaking',
    first: nothing,
    happens: (h) => {
      h.deliver({ type: 'clientSpeaking', value: 'on' });
      h.deliver({ type: 'event', name: 'clientSpeaking', value: 'on' });
    },
    hears: [],
  },
  {
    name: 'a pause and its end, asked by the flow',
    first: nothing,
    happens: (h) => {
      h.session.setPaused(true);
      h.session.setPaused(false);
    },
    hears: [],
  },
  {
    name: 'a readback heard, armed and expired',
    first: (h) => h.open(),
    happens: (h) => {
      h.finish();
      h.scheduler.advanceBy(DRAFT_LIFE_MS);
    },
    hears: ['confirmationEnded'],
  },
  {
    name: 'a minute of silence',
    first: nothing,
    happens: (h) => h.scheduler.advanceBy(60_000),
    hears: [],
  },
];

describe('[F06] call session: what does not tell the flow that the caller is active', () => {
  it.each(NOT_TOLD)(
    '[F06] $name: the flow is not told so, and hears only what it always heard',
    ({ first, happens, hears }) => {
      const h = harness();
      first(h);
      h.fresh();
      happens(h);
      expect(h.fresh()).toEqual(hears);
    },
  );

  it.each([
    ['agentSpeaking'],
    ['tokensPlayed'],
    ['ClientSpeaking'],
    ['clientspeaking'],
    ['CLIENTSPEAKING'],
    [' clientSpeaking'],
    ['clientSpeaking '],
    ['clientSpeaking\n'],
    ['client speaking'],
    ['clientSpeakingStopped'],
    [''],
    [7],
    [true],
    [null],
    [['clientSpeaking']],
    [{ name: 'clientSpeaking' }],
  ])('[F06] an info message named %j tells the flow nothing', (name) => {
    const h = harness();
    h.fresh();
    h.deliver({ type: 'info', name, value: 'on' });
    expect(h.fresh()).toEqual([]);
    expect(h.logged()).toEqual([]);
  });

  it('[F06] an info message with no name of its own tells the flow nothing: none at all, the name inside its value, under another field, or only inherited', () => {
    const h = harness();
    h.fresh();
    h.deliver({ type: 'info', value: 'on' });
    h.deliver({ type: 'info', value: { name: 'clientSpeaking' } });
    h.deliver({ type: 'info', value: 'clientSpeaking', event: 'clientSpeaking' });
    const inherited = Object.create({ name: 'clientSpeaking' }) as Record<string, unknown>;
    h.session.onMessage({ type: 'info', fields: inherited });
    expect(h.fresh()).toEqual([]);
    expect(h.logged()).toEqual([]);
  });

  interface GateKey {
    readonly result: string;
    readonly key: string;
    readonly first: (h: Harness) => void;
    readonly tracker?: () => PlaybackTracker;
  }
  const GATE_KEYS: readonly GateKey[] = [
    { result: 'discarded', key: '1', first: (h) => h.open() },
    {
      result: 'reprompted',
      key: '1',
      first: (h) => h.open(),
      tracker: createFailClosedPlaybackTracker,
    },
    { result: 'ignored', key: '4', first: (h) => h.arm() },
    { result: 'consented', key: '1', first: (h) => h.arm() },
    {
      result: 'stale',
      key: '1',
      first: (h) => {
        h.arm();
        h.version = VersionSchema.parse(6);
      },
    },
    {
      result: 'held',
      key: '1',
      first: (h) => {
        h.arm();
        h.final();
      },
    },
    { result: 'cancelled', key: '2', first: (h) => h.open() },
    { result: 'repeating', key: '7', first: (h) => h.arm() },
  ];

  it.each(GATE_KEYS)(
    '[T06] a key the gate consumes, $result: a flow with a key report hears that report alone, and one without hears nothing of the key',
    ({ result, key, first, tracker }) => {
      for (const reportKeys of [true, false]) {
        const h = harness({
          reportKeys,
          ...(tracker === undefined ? {} : { tracker: tracker() }),
        });
        first(h);
        h.fresh();
        h.press(key);
        expect(h.fresh().filter((step) => CALLER_STEPS.includes(step))).toEqual(
          reportKeys ? ['gateKey'] : [],
        );
        if (reportKeys) {
          const report = h.calls.find(({ step }) => step === 'gateKey');
          expect(report?.args[0]).toBe(result);
        }
      }
    },
  );

  it('[T06] a key the gate fails on is told as the bare fact, with a key report and without one, and goes nowhere else', () => {
    for (const reportKeys of [true, false]) {
      const h = harness({ reportKeys });
      // An entry in progress does not get the key either.
      enterQuantity()(h);
      h.arm();
      h.fresh();
      pressFailing(h, '1');
      expect(h.fresh()).toEqual(['callerActive']);
      expect(h.logged().filter(({ event }) => event === 'gateFailed')).toHaveLength(1);
      expect(h.session.gate.pending()?.state).toBe('armed');
      h.press('2');
      h.press('#');
      expect(h.calls.at(-1)?.args[0], 'the entry took no digit').toEqual({
        mode: 'quantityDigits',
        digits: '',
      });
      expect(h.steps()).not.toContain('consented');
    }
  });
});

/** One of each input that tells the fact, on a session with a quantity entry. */
function everyInput(h: Harness): void {
  h.partial();
  h.interrupt();
  h.clientSpeaking();
  h.press('1*');
  h.session.setPaused(true);
  h.partial();
  h.final();
  h.interrupt();
  h.clientSpeaking('off');
  h.session.setPaused(false);
}
const FACTS_OF_EVERY_INPUT = 9;

describe('[F06] call session: when the fact is told', () => {
  it('[F06] before the start no input tells it, and none is told later; after the start each does', () => {
    const h = harness({ start: false });
    h.session.input.collect(QUANTITY);
    everyInput(h);
    expect(h.calls).toEqual([]);
    h.session.start();
    h.scheduler.advanceBy(60_000);
    expect(h.steps()).toEqual(['started']);
    everyInput(h);
    expect(h.facts()).toBe(FACTS_OF_EVERY_INPUT);
  });

  it('[F06] once the call is over no input tells it', () => {
    const h = harness();
    h.session.input.collect(QUANTITY);
    h.session.onClosed('socket');
    everyInput(h);
    h.scheduler.advanceBy(60_000);
    expect(h.steps()).toEqual(['started', 'ended']);
  });

  it('[F06] a fact that waits behind the flow’s own work is not told when the call ended meanwhile', () => {
    const h = harness();
    h.open();
    h.on.speech = (session) => {
      h.partial();
      session.gate.end('cancelled');
    };
    // The prompt is handled before this call of the flow, so the fact waits behind it.
    h.on.confirmationEnded = () => {
      h.session.onClosed('socket');
    };
    h.final();
    expect(h.steps()).toEqual(['started', 'speech', 'confirmationEnded', 'ended']);
    expect(h.logged().filter(({ event }) => event === 'flowFailed')).toEqual([]);
  });

  it('[F06] it is a flow call like the others: never while the flow runs, after the calls posted before it and before those posted after', () => {
    const h = harness();
    h.open();
    h.on.key = (session, key) => {
      if (key !== '*') return;
      session.gate.end('cancelled');
      h.partial();
      h.press('3');
      expect(h.steps()).toEqual(['started', 'key']);
    };
    h.press('*');
    expect(h.steps()).toEqual(['started', 'key', 'confirmationEnded', 'callerActive', 'key']);
    expect(h.maxDepth()).toBe(1);
    expect(h.logged().filter(({ event }) => event === 'flowFailed')).toEqual([]);
  });

  it('[F06] an input that arrives while the flow is being told is told after it, not inside it', () => {
    const h = harness();
    let left = 2;
    h.on.callerActive = () => {
      if (left === 0) return;
      left -= 1;
      h.interrupt();
    };
    h.partial();
    expect(h.steps()).toEqual(['started', 'callerActive', 'callerActive', 'callerActive']);
    expect(h.maxDepth()).toBe(1);
  });

  it('[F06] a flow without callerActive is skipped with no log line', () => {
    const run = (active: boolean): Harness => {
      const h = harness({ active });
      h.session.input.collect(QUANTITY);
      everyInput(h);
      return h;
    };
    const without = run(false);
    expect(without.steps()).toEqual(['started']);
    expect(without.logged().map(({ event }) => event)).toEqual([
      'speechInterpretation',
      'speechInterpretation',
    ]);
    const told = run(true);
    expect(told.facts()).toBe(FACTS_OF_EVERY_INPUT);
    expect(without.logged()).toEqual(told.logged());
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Star in a digit entry
 * ------------------------------------------------------------------------------------------ */

describe('[F01] call session: the flow is told that star cleared a digit entry', () => {
  const ENTRIES: readonly { readonly name: string; readonly first: (h: Harness) => void }[] = [
    { name: 'a partial code', first: enterCode('48') },
    { name: 'a code entry with no digit', first: enterCode() },
    { name: 'a quantity entry', first: enterQuantity('12') },
    { name: 'a quantity entry with no digit', first: enterQuantity() },
    {
      name: 'a partial code while speech is paused',
      first: (h) => {
        pause(h);
        enterCode('48')(h);
      },
    },
  ];

  it.each(ENTRIES)(
    '[F01] $name: told once, with the view of the session alone, and then that the caller is active',
    ({ first }) => {
      const h = harness({ restarts: true });
      first(h);
      h.fresh();
      h.press('*');
      expect(h.fresh()).toEqual(['digitsRestarted', 'callerActive']);
      const told = h.calls.at(-2);
      expect(told?.args).toHaveLength(1);
      expect(told?.args[0]).toBe(viewOf(h));
      h.scheduler.advanceBy(60_000);
      expect(h.fresh(), 'a minute later').toEqual([]);
    },
  );

  it('[F01] not for any other key of an entry, nor for its other ends, nor for a star outside one', () => {
    const h = harness({ restarts: true });
    // A digit, the hash key, the last digit, and the idle time.
    enterCode('48')(h);
    h.press('#151');
    h.press('6');
    h.press('48');
    h.scheduler.advanceBy(CODE.idleClearMs);
    // A quantity handed over, a change of mode, and a star that is an ordinary key.
    enterQuantity('1#2')(h);
    h.session.input.setMode('conversation');
    h.press('*');
    expect(h.steps()).not.toContain('digitsRestarted');
    expect(h.steps()).toContain('digitsCollected');
    expect(h.steps()).toContain('digitsCleared');
    expect(h.steps().at(-1)).toBe('key');
  });

  it('[F01] not before the start, nor once the call is over; a flow that ends the call there hears no more of that key', () => {
    const early = harness({ restarts: true, start: false });
    enterCode('48*')(early);
    early.session.start();
    early.session.onClosed('socket');
    early.press('*');
    expect(early.steps()).toEqual(['started', 'ended']);

    const h = harness({ restarts: true });
    enterCode('48')(h);
    h.on.digitsRestarted = () => {
      h.session.onClosed('socket');
    };
    h.fresh();
    h.press('*');
    expect(h.fresh()).toEqual(['digitsRestarted', 'ended']);
  });

  it('[T15][F01] it leaves no log line, and one that fails is named as the report that follows it, which the flow still gets', () => {
    const h = harness({ restarts: true });
    enterCode('48*4*')(h);
    enterQuantity('12*')(h);
    expect(h.logged()).toEqual([]);
    h.on.digitsRestarted = () => {
      throw new Error(`could not act on 48151 and ${WORDS}`);
    };
    h.fresh();
    h.press('*');
    expect(h.fresh()).toEqual(['digitsRestarted', 'callerActive']);
    expect(h.logged().map(({ event, flowStep }) => ({ event, flowStep }))).toEqual([
      { event: 'flowFailed', flowStep: 'callerActive' },
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * While paused
 * ------------------------------------------------------------------------------------------ */

/** Everything a call did but the fact itself: what was sent and when, the flow calls, the log. */
function outcomeOf(h: Harness): unknown {
  return {
    sent: h.sent,
    calls: h.calls.filter(({ step }) => step !== 'callerActive').map(({ told }) => told),
    logged: h.logged(),
    pending: h.session.gate.pending(),
  };
}

const bothPrompts = (h: Harness): void => {
  h.partial();
  h.final();
};

describe('[F06] call session: while paused, prompts change nothing but the fact', () => {
  it('[F06] a partial and a final prompt: the flow is told twice, and there is no turn, no speech, nothing sent, no log line, and the words are nowhere', () => {
    const h = harness();
    pause(h);
    const live = h.session.turns.begin();
    const sent = h.sent.length;
    const logged = h.logged().length;
    h.fresh();
    bothPrompts(h);
    expect(h.fresh()).toEqual(['callerActive', 'callerActive']);
    // No turn began, and the one a flow holds was not invalidated.
    expect(h.session.turns.current()).toBe(live);
    expect(live.isCurrent()).toBe(true);
    h.scheduler.advanceBy(60_000);
    h.session.setPaused(false);
    h.scheduler.advanceBy(60_000);
    expect(h.sent, 'the one message is the end of the pause').toHaveLength(sent + 1);
    expect(h.logged(), 'the one line is the end of the pause').toHaveLength(logged + 1);
    expect(h.steps(), 'nothing was held for later').not.toContain('speech');
    const everything = JSON.stringify([h.sent, h.calls, h.capture.lines]);
    expect(everything).not.toMatch(WORD);
  });

  it('[T06] with a readback in flight the gate gets no signal: no interruption is counted, the readback stays in flight, and it arms and consents as if nothing had been said', () => {
    const run = (said: (h: Harness) => void): Harness => {
      const h = harness();
      pause(h);
      // Opened while paused, as a flow may: pausing ended nothing, since nothing was pending.
      h.open();
      h.scheduler.advanceBy(400);
      const before = h.session.gate.pending();
      said(h);
      expect(h.session.gate.pending()).toEqual(before);
      expect(before).toMatchObject({ state: 'reading', interruptions: 0 });
      expect(before?.utteranceId).not.toBeNull();
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
      expect(h.tokens(), 'read once').toEqual([READBACK]);
      h.finish();
      h.scheduler.advanceBy(GUARD_MS);
      said(h);
      // Not held: the words were dropped, so there is nothing to work out.
      h.press('1');
      expect(h.steps().filter((step) => step === 'consented')).toHaveLength(1);
      return h;
    };
    const spoken = run(bothPrompts);
    expect(spoken.facts()).toBe(4);
    expect(outcomeOf(spoken)).toEqual(outcomeOf(run(nothing)));
  });

  it('[T06] with a replay waiting they neither shorten nor restart the wait', () => {
    const run = (said: (h: Harness) => void): Harness => {
      const h = harness();
      pause(h);
      h.open();
      h.scheduler.advanceBy(1_000);
      h.interrupt();
      h.scheduler.advanceBy(2_500);
      said(h);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 2_500 - 1);
      expect(h.tokens()).toEqual([READBACK]);
      h.scheduler.advanceBy(1);
      expect(h.tokens()).toEqual([READBACK, READBACK]);
      expect(h.session.gate.pending()?.interruptions).toBe(1);
      return h;
    };
    const spoken = run(bothPrompts);
    // The interrupt and the two prompts.
    expect(spoken.facts()).toBe(3);
    expect(outcomeOf(spoken)).toEqual(outcomeOf(run(nothing)));
  });

  it('[F06] the queue does not wait for them: an interrupted outcome is said again at the same time, and so is an alert once speech is on again', () => {
    const run = (said: (h: Harness) => void): Harness => {
      const h = harness();
      pause(h);
      h.session.speech.say({ priority: 'outcome', render: () => 'Coffee is now one packet.' });
      h.scheduler.advanceBy(0);
      h.interrupt();
      h.scheduler.advanceBy(QUIET_MS - 1);
      said(h);
      h.scheduler.advanceBy(1);
      expect(h.tokens()).toHaveLength(2);
      h.scheduler.advanceBy(10_000);
      said(h);
      h.session.setPaused(false);
      h.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
      h.scheduler.advanceBy(0);
      expect(h.tokens().at(-1)).toBe('Tea was scanned.');
      return h;
    };
    const spoken = run(bothPrompts);
    expect(spoken.facts()).toBe(5);
    expect(outcomeOf(spoken)).toEqual(outcomeOf(run(nothing)));
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The event that the caller is speaking
 * ------------------------------------------------------------------------------------------ */

describe('[T06] call session: a clientSpeaking event changes nothing but the fact, and when a line goes that waits for the caller', () => {
  it('[T06] it reaches the tracker unchanged, and before the flow', () => {
    const order: string[] = [];
    const shown: RelayCallMessage[] = [];
    const inner = createScriptedPlaybackTracker();
    const h = harness({
      tracker: {
        variant: inner.variant,
        utteranceSent: (utterance) => inner.utteranceSent(utterance),
        observe: (message) => {
          order.push('tracker');
          shown.push(message);
          inner.observe(message);
        },
        answer: (id) => inner.answer(id),
        onChange: (listener) => inner.onChange(listener),
        observedShapes: () => inner.observedShapes(),
      },
    });
    h.on.callerActive = () => order.push('flow');
    const message = relayMessages.parseInbound(
      JSON.stringify({ type: 'info', name: 'clientSpeaking', value: 'off', extra: 7 }),
    );
    if (message.type !== 'info') throw new Error('expected an info message');
    h.session.onMessage(message);
    expect(order).toEqual(['tracker', 'flow']);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toBe(message);
    expect(message.fields).toEqual({ name: 'clientSpeaking', value: 'off', extra: 7 });
  });

  interface GateState {
    readonly name: string;
    /** Takes the call to the state, has the event sent there, and goes on to the consent. */
    readonly run: (h: Harness, event: () => void) => void;
  }

  /** Sends the event and checks that the confirmation stands as it stood. */
  const unchanged = (h: Harness, event: () => void): void => {
    const before = h.session.gate.pending();
    const live = h.session.turns.current();
    const said = h.tokens().length;
    event();
    h.scheduler.advanceBy(0);
    expect(h.session.gate.pending()).toEqual(before);
    expect(h.session.turns.current()).toBe(live);
    expect(live?.isCurrent() ?? true).toBe(true);
    expect(h.tokens()).toHaveLength(said);
  };
  const consents = (h: Harness): number => h.steps().filter((step) => step === 'consented').length;

  const GATE_STATES: readonly GateState[] = [
    {
      name: 'during a readback that is not armed',
      run: (h, event) => {
        h.open();
        h.session.turns.begin();
        h.scheduler.advanceBy(500);
        unchanged(h, event);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
        expect(h.tokens(), 'it is not read again').toEqual([READBACK]);
        h.press('1');
        expect(consents(h), 'an early key sends nothing').toBe(0);
        h.finish();
        h.scheduler.advanceBy(GUARD_MS);
        h.press('1');
      },
    },
    {
      name: 'inside the guard window',
      run: (h, event) => {
        // The window is not started again: it arms at the same millisecond.
        h.open();
        h.finish();
        h.scheduler.advanceBy(GUARD_MS - 1);
        unchanged(h, event);
        expect(h.session.gate.pending()?.state).toBe('reading');
        h.scheduler.advanceBy(1);
        expect(h.session.gate.pending()?.state).toBe('armed');
        h.press('1');
      },
    },
    {
      name: 'while armed',
      run: (h, event) => {
        h.arm();
        h.session.turns.begin();
        unchanged(h, event);
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS * 2);
        expect(h.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });
        h.press('1');
      },
    },
    {
      name: 'while the gate holds',
      run: (h, event) => {
        // The caller's words are not worked out yet, so a 1 sends nothing and has the question read
        // again; the 1 after that reading sends.
        h.arm();
        h.final();
        unchanged(h, event);
        h.press('1');
        expect(h.calls.at(-1)?.told, 'the 1 is held').toContain('held');
        h.press('1');
        h.scheduler.advanceBy(0);
        unchanged(h, event);
        h.press('1');
        expect(consents(h), 'nor does one before that reading was heard').toBe(0);
        h.finish();
        h.scheduler.advanceBy(GUARD_MS);
        h.press('1');
      },
    },
    {
      name: 'once the gate no longer holds',
      run: (h, event) => {
        // The caller's words are worked out, and the event is no new speech: the next 1 sends.
        h.arm();
        h.final();
        const turn = h.session.turns.current();
        if (turn === null) throw new Error('expected a live turn');
        h.session.gate.understood(turn);
        unchanged(h, event);
        h.press('1');
      },
    },
    {
      name: 'while a replay waits',
      run: (h, event) => {
        // The wait is neither shortened nor started again.
        h.open();
        h.interrupt();
        h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
        unchanged(h, event);
        h.scheduler.advanceBy(1);
        expect(h.tokens()).toEqual([READBACK, READBACK]);
        expect(h.session.gate.pending()?.interruptions).toBe(1);
        h.finish();
        h.scheduler.advanceBy(GUARD_MS);
        h.press('1');
      },
    },
  ];

  it.each(GATE_STATES)(
    '[T06] $name: the confirmation, its count and the live turn stay, nothing is read again, and the keys after it do what they do without it',
    ({ run }) => {
      const call = (times: number): Harness => {
        const h = harness();
        run(h, () => {
          const before = h.facts();
          for (let count = 0; count < times; count += 1)
            h.clientSpeaking(count === 0 ? 'on' : 'off');
          expect(h.facts() - before).toBe(times);
        });
        expect(consents(h)).toBe(1);
        return h;
      };
      const without = outcomeOf(call(0));
      expect(outcomeOf(call(1))).toEqual(without);
      expect(outcomeOf(call(2)), 'sent twice').toEqual(without);
    },
  );

  it('[F06][F03] the queue takes it for a sign of the caller: an alert waits until they have stopped and for the quiet window, 10 seconds at most when that is not reported, and the wait that a partial prompt set gets no shorter; nothing but the time of the alerts changes', () => {
    /** The alert goes so long from now, and not a millisecond sooner. */
    const goesAfter = (h: Harness, ms: number): void => {
      const said = h.tokens().length;
      if (ms > 0) h.scheduler.advanceBy(ms - 1);
      expect(h.tokens()).toHaveLength(said);
      h.scheduler.advanceBy(ms > 0 ? 1 : 0);
      expect(h.tokens()).toHaveLength(said + 1);
    };
    const run = (event: boolean, stops: boolean): Harness => {
      const h = harness();
      const tell = (value: string): void => {
        if (event) h.clientSpeaking(value);
      };
      const speakingMs = stops ? QUIET_MS : SPEAKING_AT_MOST_MS;
      tell('on');
      h.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
      if (stops && event) {
        h.scheduler.advanceBy(4_000);
        expect(h.tokens()).toEqual([]);
        tell('off');
      }
      goesAfter(h, event ? speakingMs : 0);
      h.partial();
      h.session.speech.say({ priority: 'alert', render: () => 'Rice was scanned.' });
      h.scheduler.advanceBy(QUIET_MS - 1);
      tell(stops ? 'off' : 'on');
      goesAfter(h, event ? speakingMs : 1);
      expect(h.tokens()).toEqual(['Tea was scanned.', 'Rice was scanned.']);
      return h;
    };
    /** All but when each message was sent. */
    const untimed = (h: Harness): unknown =>
      outcomeOf({ ...h, sent: h.sent.map(({ message }) => ({ at: 0, message })) });
    const without = untimed(run(false, false));
    const lost = run(true, false);
    expect(lost.facts()).toBe(3);
    expect(untimed(lost)).toEqual(without);
    const stopped = run(true, true);
    expect(stopped.facts()).toBe(4);
    expect(untimed(stopped)).toEqual(without);
  });

  it('[F06] it leaves a pause as it is, and speech interpretation that is on stays on; nothing is sent and the session logs nothing', () => {
    const h = harness();
    for (const value of ['on', 'off']) {
      h.clientSpeaking(value);
      expect(h.session.paused()).toBe(false);
    }
    expect(h.sent).toEqual([]);
    expect(h.logged()).toEqual([]);
    pause(h);
    const logged = h.logged();
    for (const value of ['on', 'off']) {
      h.clientSpeaking(value);
      expect(h.session.paused()).toBe(true);
    }
    expect(h.sent).toHaveLength(1);
    expect(h.logged()).toEqual(logged);
    expect(h.facts()).toBe(4);
  });

  it.each(['clientSpeaking', 'agentSpeaking'])(
    '[F06] an info message named %s between platform errors starts their count again: two errors, the message and two errors give no feed-loss notice, and a third gives one',
    (name) => {
      const h = harness();
      const notices = (): number =>
        h.logged().filter(({ event }) => event === 'feedLossNotice').length;
      h.deliver({ type: 'error' });
      h.deliver({ type: 'error' });
      h.deliver({ type: 'info', name, value: 'on' });
      h.deliver({ type: 'error' });
      h.deliver({ type: 'error' });
      expect(notices()).toBe(0);
      h.deliver({ type: 'error' });
      expect(notices()).toBe(1);
      expect(h.facts()).toBe(name === 'clientSpeaking' ? 1 : 0);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The same walk with the fact and without it
 * ------------------------------------------------------------------------------------------ */

/** A small deterministic generator, so that a failing walk can be run again from its seed. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

interface Walk {
  readonly outcome: unknown;
  /** The pending confirmation, the input mode and the pause after each step. */
  readonly states: readonly string[];
  readonly consents: number;
  readonly facts: number;
  readonly entries: number;
  /** For each input of the caller, the steps by which the flow heard of it. */
  readonly heard: readonly string[];
}

const WALK_STEPS = 150;

interface WalkOptions {
  readonly active: boolean;
  readonly reportKeys: boolean;
  /** The turn state of every partial prompt. Without it they have none. */
  readonly turnState?: string;
}

function walk(seed: number, options: WalkOptions): Walk {
  const random = seeded(seed);
  const pick = <T>(items: readonly T[]): T => {
    const item = items[Math.floor(random() * items.length)];
    if (item === undefined) throw new Error('nothing to pick from');
    return item;
  };
  const h = harness(options);
  let spoken = 0;
  h.on.speech = (session, first) => {
    // Every second utterance is worked out at once; the others leave the gate holding.
    spoken += 1;
    if (spoken % 2 === 0) session.gate.understood((first as SpeechTurn).turn);
  };
  h.on.digitsCollected = (session) => {
    session.input.setMode('conversation');
    session.speech.say({ priority: 'answer', render: () => 'The entry was taken.' });
  };
  const states: string[] = [];
  const heard: string[] = [];
  const input = (name: string, act: () => void): void => {
    const before = h.calls.length;
    act();
    const steps = h.calls
      .slice(before)
      .map(({ step }) => step)
      .filter((step) => CALLER_STEPS.includes(step));
    heard.push(`${name}: ${steps.join(' ')}`);
  };

  for (let step = 0; step < WALK_STEPS; step += 1) {
    const roll = random();
    const first = random() < 0.5;
    if (roll < 0.3) {
      const key = pick(['1', '1', '1', '2', '7', '4', '0', '#', '*']);
      input('key', () => h.press(key));
    } else if (roll < 0.36) {
      input('partial', () => h.partial(options.turnState));
    } else if (roll < 0.42) {
      input('final', () => h.final());
    } else if (roll < 0.46) {
      input('interrupt', () => h.interrupt());
    } else if (roll < 0.51) {
      input('clientSpeaking', () => h.clientSpeaking(first ? 'on' : 'off'));
    } else if (roll < 0.53) {
      input('other', () => h.deliver({ type: 'info', name: 'agentSpeaking', value: 'on' }));
    } else if (roll < 0.55) {
      input('other', () => h.deliver({ type: 'error' }));
    } else if (roll < 0.6) {
      h.session.setPaused(!h.session.paused());
    } else if (roll < 0.65) {
      if (first) h.session.input.collect({ mode: 'codeDigits', length: 3, idleClearMs: 2_000 });
      else h.session.input.collect(QUANTITY);
    } else if (roll < 0.67) {
      h.session.input.setMode(first ? 'menu' : 'conversation');
    } else if (roll < 0.71) {
      const priority = pick(['outcome', 'answer', 'alert'] as const);
      h.session.speech.say({ priority, render: () => `A line at step ${step}.` });
    } else if (roll < 0.79) {
      if (h.session.gate.pending() === null) h.open();
    } else if (roll < 0.87) {
      if ((h.session.gate.pending()?.utteranceId ?? null) !== null) h.finish();
      h.scheduler.advanceBy(pick([0, GUARD_MS - 1, GUARD_MS, GUARD_MS]));
    } else if (roll < 0.89) {
      const last = h.scripted.lastSent();
      if (last !== null) h.scripted.interrupt(last.id);
    } else {
      h.scheduler.advanceBy(pick([0, 1, GUARD_MS, QUIET_MS, 2_000, REPLAY_HOLD_LIMIT_MS]));
    }
    states.push(
      JSON.stringify([h.session.gate.pending(), h.session.input.mode(), h.session.paused()]),
    );
  }
  h.session.onClosed('socket');
  expect(h.maxDepth()).toBe(1);
  return {
    outcome: outcomeOf(h),
    states,
    consents: h.steps().filter((step) => step === 'consented').length,
    facts: h.facts(),
    entries: h.steps().filter((step) => step === 'digitsCollected').length,
    heard,
  };
}

const SEEDS = Array.from({ length: 24 }, (_, index) => index + 1);

describe('[T06] call session: a flow that takes the fact and one that does not', () => {
  it.each([
    { name: 'with a key report', reportKeys: true },
    { name: 'without a key report', reportKeys: false },
  ])(
    '[T06] $name, over seeded walks of keys, prompts, interrupts, events, pauses, entries, playback reports and time: the same messages at the same times, log lines, other flow calls, gate states and consents',
    ({ reportKeys }) => {
      let consents = 0;
      let facts = 0;
      let entries = 0;
      for (const seed of SEEDS) {
        const told = walk(seed, { active: true, reportKeys });
        const untold = walk(seed, { active: false, reportKeys });
        expect(told.states, `seed ${seed}: the states`).toEqual(untold.states);
        expect(told.outcome, `seed ${seed}: the rest of the call`).toEqual(untold.outcome);
        expect(told.consents).toBe(untold.consents);
        expect(untold.facts).toBe(0);
        consents += told.consents;
        facts += told.facts;
        entries += told.entries;
      }
      // The walks did all this, so the comparison above covers it.
      expect(consents).toBeGreaterThan(0);
      expect(entries).toBeGreaterThan(0);
      expect(facts).toBeGreaterThan(SEEDS.length);
    },
  );

  it('[F06] over the same walks a flow with a key report hears of each input of the caller by exactly one call, and of other messages by none', () => {
    const seen = new Set<string>();
    for (const seed of SEEDS) {
      for (const entry of walk(seed, { active: true, reportKeys: true }).heard) seen.add(entry);
    }
    expect([...seen].sort()).toEqual([
      'clientSpeaking: callerActive',
      'final: callerActive',
      'final: speech',
      'interrupt: callerActive',
      'key: callerActive',
      'key: digitsCollected',
      'key: gateKey',
      'key: key',
      'other: ',
      'partial: callerActive',
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The turn state of a partial prompt
 * ------------------------------------------------------------------------------------------ */

describe('[F08] call session: a partial prompt does the same whatever its turn state', () => {
  it.each(['start', 'interim', 'end'])(
    '[F08] with %s, over the same walks as with none: the same messages at the same times, log lines, flow calls, gate states and consents, and no word of it anywhere',
    (turnState) => {
      let prompts = 0;
      for (const seed of SEEDS) {
        const plain = walk(seed, { active: true, reportKeys: true });
        const stated = walk(seed, { active: true, reportKeys: true, turnState });
        expect(stated, `seed ${seed}`).toEqual(plain);
        prompts += stated.heard.filter((entry) => entry === 'partial: callerActive').length;
      }
      expect(prompts).toBeGreaterThan(SEEDS.length);
    },
  );

  it('[F08] it interrupts a readback in flight, which is read again after the quiet window, and an alert waits for that window too', () => {
    for (const turnState of [undefined, 'start', 'interim', 'end']) {
      const h = harness();
      h.open();
      h.scheduler.advanceBy(500);
      h.partial(turnState);
      expect(h.session.gate.pending(), turnState).toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 1,
      });
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(h.tokens(), turnState).toEqual([READBACK, READBACK]);

      const alerted = harness();
      alerted.partial(turnState);
      alerted.session.speech.say({ priority: 'alert', render: () => 'Tea was scanned.' });
      alerted.scheduler.advanceBy(QUIET_MS - 1);
      expect(alerted.tokens(), turnState).toEqual([]);
      alerted.scheduler.advanceBy(1);
      expect(alerted.tokens(), turnState).toEqual(['Tea was scanned.']);
      expect(JSON.stringify([h.sent, h.calls, alerted.sent, alerted.calls])).not.toMatch(WORD);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Failures and the log
 * ------------------------------------------------------------------------------------------ */

describe('[T15] call session: the fact and the log', () => {
  it.each(TOLD)(
    '[T15] $name, with a flow that throws at it: one line with the fixed words of a failed flow step, and the call goes on',
    ({ first, happens }) => {
      const h = harness();
      first(h);
      const failures = (): Record<string, unknown>[] =>
        h.logged().filter(({ event }) => event === 'flowFailed');
      h.on.callerActive = () => {
        throw new Error(`could not act on 48151 and ${WORDS}`);
      };
      expect(() => happens(h)).not.toThrow();
      expect(failures()).toEqual([
        {
          level: 50,
          call: 'callhandle',
          event: 'flowFailed',
          flowStep: 'callerActive',
          msg: 'the call flow failed',
        },
      ]);
      h.on.callerActive = undefined;
      // The call goes on: the same session still says a line and hands a key and speech over.
      h.session.gate.end('cancelled');
      h.session.setPaused(false);
      h.session.input.setMode('conversation');
      h.fresh();
      h.session.speech.say({ priority: 'answer', render: () => 'The call goes on.' });
      h.scheduler.advanceBy(0);
      expect(h.tokens().at(-1)).toBe('The call goes on.');
      h.press('3');
      h.final();
      h.partial();
      expect(h.fresh()).toEqual(['key', 'speech', 'callerActive']);
      expect(failures()).toHaveLength(1);
    },
  );

  it('[T15] a call full of such inputs: the session’s only lines are those of the pause and of the end, with no key and no word, also in what the flow is handed', () => {
    const h = harness();
    for (let round = 0; round < 20; round += 1) {
      h.session.input.collect(round % 2 === 0 ? CODE : QUANTITY);
      h.press('48*15*');
      h.partial();
      h.interrupt();
      h.clientSpeaking(WORDS);
      h.session.setPaused(true);
      h.partial();
      h.final();
      h.press('162*');
      h.session.setPaused(false);
      h.scheduler.advanceBy(500);
    }
    h.session.onClosed('socket');
    // Each round: ten keys, three prompts, an interrupt and an event.
    expect(h.facts()).toBe(20 * 15);
    expect(h.steps().filter((step) => step !== 'callerActive')).toEqual(['started', 'ended']);
    expect(h.calls.every(({ step, args }) => step !== 'callerActive' || args.length === 1)).toBe(
      true,
    );
    expect(new Set(h.logged().map(({ event }) => event))).toEqual(
      new Set(['speechInterpretation', 'callSessionEnded']),
    );
    expect(h.logged()).toHaveLength(20 * 2 + 1);
    expectCleanLog(h.capture);
    expect(JSON.stringify([h.sent, h.calls])).not.toMatch(WORD);
  });
});
