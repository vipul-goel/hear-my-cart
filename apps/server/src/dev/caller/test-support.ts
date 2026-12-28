import { AI_PROVIDERS } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';

import {
  TYPED_CALL_CLOSES,
  frameOf,
  readTerminalMessage,
  type ServerMessage,
  type TerminalMessage,
  type TypedCallClose,
} from '../typed-call/protocol.js';
import type { Dial, DialEvents, DialFailure } from './connection.js';
import { readTypedLine } from './input.js';
import { MOCK_CALL_LABEL, type TextSink } from './label.js';
import { runTypedCaller, type TypedCallerOptions } from './run.js';

/*
 * Helpers of the typed caller's tests: typed input with no terminal, a sink that keeps what is
 * printed, a server in memory, and a run of the typed caller on a fake clock.
 */

/** Where the fake clock starts: 2026-01-01, midnight UTC. */
export const START_MS = 1_767_225_600_000;

/** The name of a live provider, as the contract lists it. */
export function liveProvider(): string {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return provider;
}

/** A complete production environment. Secret-shaped values are built at run time. */
export function productionEnv(): Record<string, string> {
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: liveProvider(),
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: 's'.repeat(48),
  };
}

/** A line as the typed caller prints it: labelled, or the bare label for a blank line. */
export function labelled(line: string): string {
  return line.length > 0 ? `${MOCK_CALL_LABEL} ${line}` : MOCK_CALL_LABEL;
}

/** What the agent says, as the typed caller prints it. */
export function agentLine(words: string): string {
  return labelled(`Agent: ${words}`);
}

/** A sink that keeps everything written to it. */
export interface TextCapture {
  readonly sink: TextSink;
  /** Everything written so far. */
  text(): string;
  /** Every finished line written so far. */
  lines(): string[];
}

export function textCapture(): TextCapture {
  let text = '';
  return {
    sink: {
      write(chunk: string): void {
        text += chunk;
      },
    },
    text: (): string => text,
    lines: (): string[] => text.split('\n').slice(0, -1),
  };
}

/** Typed lines, read one at a time, that tell how they were read. */
export interface TypedInput {
  readonly lines: AsyncIterable<string>;
  /** How many lines were taken. */
  taken(): number;
  /** True once reading was stopped before the end. */
  stopped(): boolean;
  /** What `peek` gave when reading began, or null when it never began. */
  openedWith(): string | null;
}

export function typedInput(typed: readonly string[], peek: () => string = () => ''): TypedInput {
  let taken = 0;
  let stopped = false;
  let opened: string | null = null;
  const lines: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => {
      opened ??= peek();
      return {
        next(): Promise<IteratorResult<string, undefined>> {
          const value = typed[taken];
          if (value === undefined) return Promise.resolve({ done: true, value: undefined });
          taken += 1;
          return Promise.resolve({ done: false, value });
        },
        return(): Promise<IteratorResult<string, undefined>> {
          stopped = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
  return {
    lines,
    taken: (): number => taken,
    stopped: (): boolean => stopped,
    openedWith: (): string | null => opened,
  };
}

/** A keyboard: lines arrive when the test types them, and the input ends when it says so. */
export interface Keyboard {
  readonly lines: AsyncIterable<string>;
  type(line: string): void;
  end(): void;
  /** Types the first characters of a sentence, as far as the typed caller asks to hear of it. */
  begin(): void;
  /** How the typed caller asks for that, as from the real keyboard. */
  readonly onTyping: (begun: () => void) => () => void;
}

/**
 * How long a person here takes to type a sentence, in milliseconds. A real one takes longer: this is
 * short, so that a test can have two sentences typed before the first answer is on the screen.
 */
export const TYPING_MS = 100;

/** True for a typed line that is a sentence: not blank, no keys and no command. */
export function isSentence(line: string): boolean {
  return readTypedLine(line).kind === 'speech';
}

export function keyboard(): Keyboard {
  const listeners = new Set<() => void>();
  const typed: string[] = [];
  let ended = false;
  let waiting: ((result: IteratorResult<string, undefined>) => void) | null = null;
  const deliver = (): void => {
    if (waiting === null) return;
    const line = typed.shift();
    if (line === undefined && !ended) return;
    const resolve = waiting;
    waiting = null;
    resolve(line === undefined ? { done: true, value: undefined } : { done: false, value: line });
  };
  return {
    lines: {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<string, undefined>>((resolve) => {
            waiting = resolve;
            deliver();
          }),
      }),
    },
    type(line: string): void {
      typed.push(line);
      deliver();
    },
    end(): void {
      ended = true;
      deliver();
    },
    begin(): void {
      for (const begun of listeners) begun();
    },
    onTyping(begun: () => void): () => void {
      listeners.add(begun);
      return () => {
        listeners.delete(begun);
      };
    },
  };
}

/** One message of the terminal, and when it was sent. */
export interface Received {
  readonly at: number;
  readonly message: TerminalMessage;
}

/** A server in memory: the test says what it sends, and reads what the terminal sent. */
export interface ServerInMemory {
  readonly dial: Dial;
  /** The ports dialled. */
  dialled(): readonly number[];
  received(): readonly Received[];
  /** The messages received, without their times. */
  messages(): TerminalMessage[];
  /** Sends a line of the agent under the next number, and gives the number. */
  say(text: string): number;
  send(message: ServerMessage): void;
  /** Sends a frame as it stands; null is a frame that is not text. */
  sendFrame(frame: string | null): void;
  /** Closes the socket with one of the contract's codes, or with any code. */
  close(why: TypedCallClose | number): void;
  /** True once the terminal hung up. */
  hungUp(): boolean;
}

export interface ServerInMemoryOptions {
  readonly now: () => number;
  /** Refuses the dial. */
  readonly refuse?: DialFailure;
  /** Called with each message of the terminal. */
  readonly answer?: (message: TerminalMessage, server: ServerInMemory) => void;
}

export function serverInMemory(options: ServerInMemoryOptions): ServerInMemory {
  const ports: number[] = [];
  const received: Received[] = [];
  let events: DialEvents | null = null;
  let hungUp = false;
  let spoken = 0;

  const open = (): DialEvents => {
    if (events === null) throw new Error('the typed caller is not connected');
    return events;
  };
  const server: ServerInMemory = {
    dial(port, dialEvents) {
      ports.push(port);
      if (options.refuse !== undefined) {
        dialEvents.failed(options.refuse);
        return;
      }
      events = dialEvents;
      dialEvents.opened({
        send(frame) {
          if (events === null) return;
          const message = readTerminalMessage(frame);
          if (message === null) throw new Error('the terminal sent an unreadable frame');
          received.push({ at: options.now(), message });
          options.answer?.(message, server);
        },
        close() {
          if (events !== null) {
            events = null;
            hungUp = true;
            dialEvents.closed(1000);
          }
          return Promise.resolve();
        },
      });
    },
    dialled: () => ports,
    received: () => received,
    messages: () => received.map((entry) => entry.message),
    say(text) {
      spoken += 1;
      server.send({ type: 'line', line: spoken, text });
      return spoken;
    },
    send(message) {
      open().frame(frameOf(message));
    },
    sendFrame(frame) {
      open().frame(frame);
    },
    close(why) {
      const told = open();
      events = null;
      told.closed(typeof why === 'number' ? why : TYPED_CALL_CLOSES[why].code);
    },
    hungUp: () => hungUp,
  };
  return server;
}

export interface CallerOptions
  extends
    Omit<ServerInMemoryOptions, 'now'>,
    Pick<TypedCallerOptions, 'onTyping' | 'sentenceTakesMs'> {
  readonly env?: Record<string, string>;
  readonly lines: AsyncIterable<string>;
  readonly atKeyboard: boolean;
  /** Where the call is printed; by default, a capture. */
  readonly out?: TextCapture;
}

/** A typed caller that is running on a fake clock. */
export interface RunningCaller {
  readonly out: TextCapture;
  readonly err: TextCapture;
  readonly scheduler: FakeScheduler;
  readonly server: ServerInMemory;
  /** Ctrl-C, as often as it is called. Fails when the typed caller does not listen for it. */
  readonly interrupt: () => void;
  /** True while the typed caller listens for Ctrl-C. */
  readonly listens: () => boolean;
  /** The exit code, or null while it runs. */
  readonly code: () => number | null;
  /** Lets the call run until the typed caller returns, and gives its exit code. */
  readonly finish: () => Promise<number>;
}

/** Starts the typed caller on a fake clock against a server in memory. */
export async function startCaller(options: CallerOptions): Promise<RunningCaller> {
  const { env = {}, lines, atKeyboard, out = textCapture(), refuse, answer } = options;
  const scheduler = createFakeScheduler(START_MS);
  const err = textCapture();
  const server = serverInMemory({ now: () => scheduler.now(), refuse, answer });
  const result: { code: number | null; error: unknown } = { code: null, error: null };
  let hangUp: (() => void) | null = null;
  void runTypedCaller({
    env,
    lines,
    out: out.sink,
    err: err.sink,
    atKeyboard,
    onTyping: options.onTyping,
    sentenceTakesMs: options.sentenceTakesMs,
    services: { clock: scheduler, scheduler },
    onInterrupt: (listener) => {
      hangUp = listener;
      return () => {
        hangUp = null;
      };
    },
    dial: server.dial,
  }).then(
    (code) => {
      result.code = code;
    },
    (error: unknown) => {
      result.error = error;
    },
  );
  const check = (): number | null => {
    if (result.error !== null) throw new Error('the typed caller failed', { cause: result.error });
    return result.code;
  };
  await scheduler.advanceByAsync(0);
  return {
    out,
    err,
    scheduler,
    server,
    interrupt(): void {
      if (hangUp === null) throw new Error('the typed caller does not listen for an interrupt');
      hangUp();
    },
    listens: () => hangUp !== null,
    code: check,
    async finish(): Promise<number> {
      for (let step = 0; step < 2_000 && check() === null; step += 1) {
        await scheduler.advanceByAsync(50);
      }
      const code = check();
      if (code === null) throw new Error('the typed caller never returned');
      return code;
    },
  };
}
