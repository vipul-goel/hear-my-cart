import type { EnvSource } from '@hear-my-cart/contracts';
import type { Clock, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import {
  formatConfigIssues,
  loadConfig,
  type LoadConfigResult,
  type TimingConfig,
} from '../../config/index.js';
import {
  MAX_TYPED_KEYS,
  MAX_TYPED_SENTENCE_LENGTH,
  TYPED_CALL_CLOSES,
  frameOf,
  readServerMessage,
  type ServerMessage,
} from '../typed-call/protocol.js';
import {
  dialTypedCall,
  type Dial,
  type DialFailure,
  type TypedCallConnection,
} from './connection.js';
import { INPUT_SCHEME, readTypedLine, type TypedLine } from './input.js';
import { printLabelled, type TextSink } from './label.js';
import { MORE_MARK, createLineShower } from './pace.js';

/*
 * One typed call, seen from the terminal. It refuses production mode before it opens anything,
 * dials the running server, prints the banner, shows what the agent says at reading pace, and
 * sends what is typed. When a line has been shown to its end it tells the server so; that report
 * is how the server knows whether a key came before or after the end of that line. Whether a key
 * counts is for the server to decide: the terminal only says that the agent had not finished.
 *
 * The call itself runs on the server: the terminal decides nothing about it. The exit code is 0
 * when a call ran and ended, whoever ended it, and 1 when none could start. When the typed lines
 * cannot be read any more during a call, the call is hung up and `runTypedCaller` rejects: the
 * command then says so in one sentence and exits 1.
 */

/** The one line printed, on standard error, when the configuration is in production mode. */
export const PRODUCTION_REFUSAL =
  'The typed caller is for local development only and never runs in production mode. Nothing was started.';

/** How often the terminal looks whether the call is quiet, in milliseconds. */
export const QUIET_POLL_MS = 50;
/** The least time with nothing new before the call counts as quiet, in milliseconds. */
export const MIN_QUIET_MS = 1_000;
/** How much longer than the guard window that time is at least, in milliseconds. */
export const QUIET_MARGIN_MS = 500;
/** How much longer than the model timeout an answer is waited for at most, in milliseconds. */
export const ANSWER_GRACE_MS = 1_500;

/** What is printed after keys typed while any line was not yet shown to its end. A fact only. */
export const NOT_FINISHED_NOTE = ' (the agent had not finished)';

export interface TypedCallerServices {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
}

export interface TypedCallerOptions {
  /** The environment the configuration is read from. */
  readonly env: EnvSource;
  /** The typed lines, read one at a time. The end of the input hangs up. */
  readonly lines: AsyncIterable<string>;
  /** Where the banner and the call are printed. */
  readonly out: TextSink;
  /** Where it is printed why no call could be started. */
  readonly err: TextSink;
  /**
   * True when a person types at a keyboard: every line is sent at once, also while the agent has
   * not finished. False for a pipe or a file: each line waits until the call is quiet.
   */
  readonly atKeyboard: boolean;
  /** The terminal's clock and timers. */
  readonly services: TypedCallerServices;
  /**
   * How an interrupt (Ctrl-C) reaches the call. Called once connected, with what hangs up at once;
   * hanging up again does nothing. What it returns is called once the socket is closed.
   */
  readonly onInterrupt?: (hangUp: () => void) => () => void;
  /** How the server is reached. The default opens a real socket to this computer. */
  readonly dial?: Dial;
}

/** True when the environment asks for production mode, whether or not it loads. */
function asksForProduction(env: EnvSource, loaded: LoadConfigResult): boolean {
  return loaded.ok ? loaded.config.mode === 'production' : env.APP_MODE === 'production';
}

/** What the typed caller prints once it is connected, before the call says anything. */
export function bannerLines(port: number): readonly string[] {
  return [
    'Mocked call for local development only. This is not a real phone call.',
    'There is no phone line, no telephony provider and no real speech.',
    `The call runs on the server at port ${String(port)}, in the call session a phone call gets, with the register and the cashier page of that server.`,
    `What the agent says appears one sentence at a time. "${MORE_MARK.trim()}" means that the agent has not finished.`,
    'A 1 that confirms a request counts only after the whole request has been shown; before that it sends nothing, and the agent says so.',
    'The server learns that the agent has finished a line because this terminal tells it, once it has shown the line to its end; a phone call does not work that way.',
    '',
    ...INPUT_SCHEME,
    '',
  ];
}

/** The sentence for a call that could not be started. */
export function dialFailureLine(why: DialFailure, port: number): string {
  const at = `port ${String(port)}`;
  switch (why) {
    case 'noServer':
      return `No server is running on ${at}: start it with "npm run dev:mock" in another terminal, then run this again.`;
    case 'noTypedCall':
      return `The server on ${at} takes no typed call, because it is not this project's server in local mode.`;
    case 'refused':
      return `The server on ${at} refused the typed call.`;
    case 'failed':
      return `The typed call to ${at} could not be started.`;
  }
}

/** The sentence for a socket that closed before the agent ended the call. */
function closeLine(code: number): string {
  switch (code) {
    // After anything the server said, this code means that the agent ended the call.
    case TYPED_CALL_CLOSES.ended.code:
      return 'The server ended the call before it began.';
    case TYPED_CALL_CLOSES.goingAway.code:
      return 'The server stopped, so the call is over.';
    case TYPED_CALL_CLOSES.unreadable.code:
      return 'The server could not read what this terminal sent, so it ended the call.';
    case TYPED_CALL_CLOSES.failed.code:
      return 'The call failed on the server, so it is over.';
    case TYPED_CALL_CLOSES.busy.code:
      return 'The server has as many calls as it takes, so it did not take this one.';
    default:
      return 'The connection to the server was lost, so the call is over.';
  }
}

type SentLine = Extract<TypedLine, { readonly kind: 'speech' | 'keys' }>;

interface CallDeps {
  readonly out: TextSink;
  readonly services: TypedCallerServices;
  readonly timing: Pick<TimingConfig, 'consentGuardMs' | 'modelTimeoutMs'>;
  readonly connection: TypedCallConnection;
}

/** A connected call, as the terminal runs it. */
interface TerminalCall {
  readonly over: boolean;
  /** Settles once the call is over: true when a call ran. */
  readonly ended: Promise<boolean>;
  /** A frame from the server; null for one that is not text. */
  frame(text: string | null): void;
  /** The socket closed. */
  closed(code: number): void;
  /** A typed line. */
  type(line: TypedLine): void;
  endOfInput(): void;
  /** Resolves once the call is quiet, and at once when it is over. */
  quiet(): Promise<void>;
  /** Prints nothing more and leaves no timer. */
  stop(): void;
}

function runCall({ out, services, timing, connection }: CallDeps): TerminalCall {
  const { clock, scheduler } = services;
  const quietMs = Math.max(MIN_QUIET_MS, timing.consentGuardMs + QUIET_MARGIN_MS);
  const answerMs = timing.modelTimeoutMs + ANSWER_GRACE_MS;

  let over = false;
  /** True once the server has said anything: a call ran. */
  let ran = false;
  let agentEnded = false;
  /** When the last thing happened that the quiet is counted from. */
  let lastAt = clock.now();
  /** Until when an answer is waited for, or null when none is. The call speaks first. */
  let answerBy: number | null = lastAt + answerMs;
  let look: { readonly timer: TimerHandle; readonly resolve: () => void } | null = null;
  let markEnded: (callRan: boolean) => void = () => undefined;
  const ended = new Promise<boolean>((resolve) => {
    markEnded = resolve;
  });

  const print = (text: string): void => {
    printLabelled(out, text);
  };

  const lines = createLineShower({
    scheduler,
    print: (sentence) => {
      print(`Agent: ${sentence}`);
    },
    shown: (line) => {
      lastAt = clock.now();
      if (agentEnded) finishForAgent();
      else connection.send(frameOf({ type: 'shown', line }));
    },
  });

  const stop = (): void => {
    over = true;
    lines.stop();
    look?.timer.cancel();
    look?.resolve();
    look = null;
  };

  const finish = (words: string, callRan: boolean): void => {
    if (over) return;
    stop();
    print(words);
    markEnded(callRan);
  };

  /** The agent ended the call: it is over once everything it said has been shown. */
  function finishForAgent(): void {
    agentEnded = true;
    if (!lines.busy) finish('The agent ended the call.', true);
  }

  const take = (message: ServerMessage): void => {
    switch (message.type) {
      case 'line':
        answerBy = null;
        lines.show(message.line, message.text);
        return;
      case 'setting':
        print(`(Setting: ${message.name} is now ${String(message.value)}.)`);
        return;
      case 'note':
        print(`(The agent sent a ${message.sent} message, which does nothing in a typed call.)`);
        return;
      case 'end':
        finishForAgent();
        return;
    }
  };

  const send = (line: SentLine): void => {
    if (agentEnded) {
      print('That was not sent: the agent is ending the call.');
      return;
    }
    if (line.kind === 'speech') {
      if (line.text.length > MAX_TYPED_SENTENCE_LENGTH) {
        const most = String(MAX_TYPED_SENTENCE_LENGTH);
        print(`That sentence was not sent: it is longer than ${most} characters.`);
        return;
      }
      print(`You said: ${line.text}`);
      connection.send(frameOf({ type: 'speech', text: line.text }));
      answerBy = clock.now() + answerMs;
    } else {
      if (line.keys.length > MAX_TYPED_KEYS) {
        print(`Those keys were not sent: there are more than ${String(MAX_TYPED_KEYS)}.`);
        return;
      }
      print(`You pressed: ${line.keys.join(' ')}${lines.busy ? NOT_FINISHED_NOTE : ''}`);
      connection.send(frameOf({ type: 'keys', keys: [...line.keys] }));
    }
    lastAt = clock.now();
  };

  const isQuiet = (): boolean => {
    const now = clock.now();
    if (lines.busy || (answerBy !== null && now < answerBy)) return false;
    return now - lastAt >= quietMs;
  };

  return Object.freeze({
    get over(): boolean {
      return over;
    },
    ended,

    frame(text: string | null): void {
      if (over || agentEnded) return;
      const message = text === null ? null : readServerMessage(text);
      if (message === null) {
        finish('This terminal could not read what the server sent, so it ended the call.', ran);
        return;
      }
      ran = true;
      lastAt = clock.now();
      take(message);
    },

    closed(code: number): void {
      if (over || agentEnded) return;
      if (ran && code === TYPED_CALL_CLOSES.ended.code) finishForAgent();
      else finish(closeLine(code), ran);
    },

    type(line: TypedLine): void {
      if (over) return;
      switch (line.kind) {
        case 'nothing':
          return;
        case 'help':
          print(INPUT_SCHEME.join('\n'));
          return;
        case 'notCommand':
          print(['That is not a command.', ...INPUT_SCHEME].join('\n'));
          return;
        case 'hangUp':
          finish('You hung up.', true);
          return;
        case 'speech':
        case 'keys':
          send(line);
          return;
      }
    },

    endOfInput(): void {
      finish('End of input.\nYou hung up.', true);
    },

    quiet(): Promise<void> {
      return new Promise<void>((resolve) => {
        const check = (): void => {
          look = null;
          if (over || isQuiet()) resolve();
          else look = { timer: scheduler.schedule(QUIET_POLL_MS, check), resolve };
        };
        check();
      });
    },

    stop,
  });
}

/** Hands the typed lines to the call until the input ends or the call is over. */
async function converse(
  call: TerminalCall,
  iterator: AsyncIterator<string>,
  atKeyboard: boolean,
): Promise<void> {
  const callOver = call.ended.then((): null => null);
  while (!call.over) {
    // A piped line is read only once the call is quiet, so none is read after the agent ended it.
    if (!atKeyboard) await call.quiet();
    if (call.over) return;
    const reading = iterator.next();
    // A line still being read when the call ends is never handed over.
    void reading.catch(() => undefined);
    const next = await Promise.race([reading, callOver]);
    if (next === null) return;
    // A slow pipe: the agent may have spoken while the line was on its way.
    if (!atKeyboard) await call.quiet();
    if (next.done === true) call.endOfInput();
    else call.type(readTypedLine(next.value));
  }
}

/** Runs the typed caller. Resolves with the process's exit code. */
export async function runTypedCaller(options: TypedCallerOptions): Promise<number> {
  const { env, lines, out, err, atKeyboard, services, onInterrupt, dial = dialTypedCall } = options;
  const loaded = loadConfig(env);
  if (asksForProduction(env, loaded)) {
    printLabelled(err, PRODUCTION_REFUSAL);
    return 1;
  }
  if (!loaded.ok) {
    printLabelled(
      err,
      ['The configuration was refused:', ...formatConfigIssues(loaded.issues)].join('\n'),
    );
    return 1;
  }
  const { port, timing } = loaded.config;

  /** From the open socket to the closed one. */
  const run = async (connection: TypedCallConnection, call: TerminalCall): Promise<number> => {
    const forgetInterrupt = onInterrupt?.(() => {
      call.type({ kind: 'hangUp' });
    });
    try {
      // Reading starts here, before the call says anything, so that nothing typed early is lost.
      const iterator = lines[Symbol.asyncIterator]();
      try {
        await converse(call, iterator, atKeyboard);
        return (await call.ended) ? 0 : 1;
      } finally {
        // Not awaited: a reader that still waits for a line may answer only after that line.
        void Promise.resolve(iterator.return?.()).catch(() => undefined);
      }
    } finally {
      call.stop();
      await connection.close();
      forgetInterrupt?.();
    }
  };

  return new Promise<number>((resolve, reject) => {
    let call: TerminalCall | null = null;
    dial(port, {
      opened(connection) {
        printLabelled(out, bannerLines(port).join('\n'));
        call = runCall({ out, services, timing, connection });
        run(connection, call).then(resolve, reject);
      },
      failed(why) {
        printLabelled(err, dialFailureLine(why, port));
        resolve(1);
      },
      frame(text) {
        call?.frame(text);
      },
      closed(code) {
        call?.closed(code);
      },
    });
  });
}
