import { setImmediate as nextTurn } from 'node:timers/promises';

import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';
import { WebSocket } from 'ws';

import type { TestApp } from '../../../../../../tests/support/harness.js';
import { MORE_MARK } from '../pace.js';
import { PIPED_SENTENCE_MS, bannerLines, runTypedCaller, type TypedCallerOptions } from '../run.js';
import { agentLine, textCapture, typedInput, type TextCapture } from '../test-support.js';

/*
 * The typed caller against the real server: the app of the test harness, which listens on this
 * computer, and the terminal with its own client, which dials it. Nothing between the two is
 * replaced. Only the time is: both sides use the app's fake clock.
 *
 * The sockets are real, so a frame arrives when the event loop gets to it. The clock therefore
 * moves from one timer to the next, and stands still after each until nothing is on its way: every
 * frame of either side has been read, and what it set off has been done. What a run prints then
 * depends on the timers alone, and not on how fast the computer is.
 */

/** The real-time limit of every wait, in milliseconds: less than the limit of a test. */
const DEADLINE_MS = 4_000;

/**
 * Longer than the simulated cashier of a solo demo needs for its five items, at one a second, once
 * the first line of the demo was shown and while nothing is typed.
 */
export const SCANNED_AFTER_MS = 10_000;

/** What the terminal prints while it shows a line of the agent, given its sentences. */
export function shownAs(...sentences: readonly string[]): string[] {
  return sentences.map((sentence, index) =>
    agentLine(index < sentences.length - 1 ? `${sentence}${MORE_MARK}` : sentence),
  );
}

interface CountedScheduler {
  readonly scheduler: Scheduler;
  /** The timers that have neither fired nor been cancelled. */
  readonly pending: () => number;
  /** Every timer there ever was. */
  readonly scheduled: () => number;
}

/** The app's scheduler, as one side of the call uses it: it counts the timers of that side alone. */
function countTimers(base: Scheduler): CountedScheduler {
  const pending = new Set<object>();
  let scheduled = 0;
  return {
    scheduler: {
      schedule(delayMs: number, callback: () => void): TimerHandle {
        const timer = {};
        const handle = base.schedule(delayMs, () => {
          pending.delete(timer);
          callback();
        });
        pending.add(timer);
        scheduled += 1;
        return {
          cancel(): void {
            pending.delete(timer);
            handle.cancel();
          },
        };
      },
    },
    pending: () => pending.size,
    scheduled: () => scheduled,
  };
}

/** The server's ends of its sockets, also of those that are closing. */
function socketsOf(server: TestApp): WebSocket[] {
  return [...server.app.fastify.websocketServer.clients];
}

/** How many sockets the server holds, also those that are closing. */
export function socketCount(server: TestApp): number {
  return socketsOf(server).length;
}

/**
 * Resolves once the terminal has read all that was sent to it on this socket, and the server all
 * that the terminal had sent by then: the terminal answers a ping in its turn, like any frame. It
 * answers a close in its turn too, so for a socket that the server is closing, with the last words
 * of the call perhaps still on their way, the end of the socket says the same.
 */
function roundTrip(socket: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (): void => {
      clearTimeout(limit);
      socket.off('pong', done);
      socket.off('close', done);
      resolve();
    };
    const limit = setTimeout(() => {
      reject(new Error('Gave up waiting for the terminal to answer a ping or a close.'));
    }, DEADLINE_MS);
    socket.once('pong', done);
    socket.once('close', done);
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  });
}

export interface TerminalOptions extends Pick<TypedCallerOptions, 'onTyping'> {
  readonly lines: AsyncIterable<string>;
  readonly atKeyboard: boolean;
  readonly out?: TextCapture;
}

/** A typed caller that runs against the real server. */
export interface RunningTerminal {
  readonly out: TextCapture;
  readonly err: TextCapture;
  /** What was printed after the banner. */
  spoken(): string[];
  /** The exit code, or null while it runs. */
  code(): number | null;
  /** The terminal's own timers that are still pending. The server's are not among them. */
  timers(): number;
  /** Lets both sides do what is due now and read what is on its way. The time does not move. */
  settle(): Promise<void>;
  /** Lets this much time pass. */
  pass(ms: number): Promise<void>;
  /** Lets time pass, from one timer to the next, until this holds. Fails by name at the limit. */
  until(holds: () => boolean, awaited: string): Promise<void>;
  /** Lets the call run until the typed caller returns, and gives its exit code. */
  finish(): Promise<number>;
}

/**
 * Starts the typed caller with its real client, and returns once it is connected or has failed. As
 * the command does, it tells the server before each piped sentence that it has begun, and gives the
 * sentence the time that a person's would take.
 */
export async function startTerminal(
  server: TestApp,
  options: TerminalOptions,
): Promise<RunningTerminal> {
  const { lines, atKeyboard, out = textCapture() } = options;
  const { scheduler, capture } = server;
  const err = textCapture();
  const timers = countTimers(scheduler);
  const result: { code: number | null; error: unknown } = { code: null, error: null };
  void runTypedCaller({
    env: { PORT: String(server.port) },
    lines,
    out: out.sink,
    err: err.sink,
    atKeyboard,
    onTyping: options.onTyping,
    sentenceTakesMs: PIPED_SENTENCE_MS,
    services: { clock: scheduler, scheduler: timers.scheduler },
  }).then(
    (code) => {
      result.code = code;
    },
    (error: unknown) => {
      result.error = error;
    },
  );
  const code = (): number | null => {
    if (result.error !== null) throw new Error('the typed caller failed', { cause: result.error });
    return result.code;
  };

  /**
   * Changes with every frame that does anything: the server logs each one it reads, and the
   * terminal prints it, or starts to show it on a timer.
   */
  const progress = (): string =>
    [capture.lines.length, out.text().length, err.text().length, timers.scheduled(), code()].join();

  const settle = async (): Promise<void> => {
    const giveUpAt = performance.now() + DEADLINE_MS;
    let before: string;
    do {
      if (performance.now() > giveUpAt) throw new Error('Gave up waiting for the call to settle.');
      before = progress();
      await scheduler.advanceByAsync(0);
      await Promise.all(socketsOf(server).map(roundTrip));
    } while (progress() !== before);
  };

  /** True while the next thing to happen is a timer: the terminal shows a line, or a call is on. */
  const waitsForTime = (): boolean => timers.pending() > 0 || socketCount(server) > 0;

  /** Moves to the next timer and no further, at most to this time. */
  const step = async (latest = Number.POSITIVE_INFINITY): Promise<void> => {
    const next = Math.min(scheduler.nextDeadline() ?? latest, latest);
    if (!Number.isFinite(next)) throw new Error('No timer is left, so nothing more can happen.');
    await scheduler.advanceByAsync(Math.max(0, next - scheduler.now()));
    await settle();
  };

  const until = async (holds: () => boolean, awaited: string): Promise<void> => {
    const giveUpAt = performance.now() + DEADLINE_MS;
    // What was typed just now is on its way, and no time passes before it has arrived.
    await settle();
    while (!holds()) {
      if (performance.now() > giveUpAt) {
        throw new Error(`Gave up waiting for ${awaited}. Printed:\n${out.text()}${err.text()}`);
      }
      // A socket that opens or closes takes turns of the event loop and none of the call's time.
      if (waitsForTime()) await step();
      else await nextTurn();
    }
  };

  const connected = (): boolean => out.text().length > 0 || code() !== null;
  const giveUpAt = performance.now() + DEADLINE_MS;
  while (!connected()) {
    if (performance.now() > giveUpAt) throw new Error('Gave up waiting for the dial.');
    await nextTurn();
  }
  await settle();

  return {
    out,
    err,
    spoken: () => out.lines().slice(bannerLines(server.port).length),
    code,
    timers: timers.pending,
    settle,
    async pass(ms) {
      await settle();
      const end = scheduler.now() + ms;
      while (scheduler.now() < end) await step(end);
    },
    until,
    async finish() {
      await until(() => code() !== null, 'the typed caller to return');
      return code() ?? Number.NaN;
    },
  };
}

/** Runs the typed caller over lines from a pipe until it returns. */
export async function runPiped(server: TestApp, typed: readonly string[]) {
  const input = typedInput(typed);
  const terminal = await startTerminal(server, { lines: input.lines, atKeyboard: false });
  return { terminal, input, code: await terminal.finish() };
}

/** The first line of a solo demo, on the screen. */
const DEMO_STARTED = agentLine('This is a solo demo, and the cashier is simulated.');

/**
 * As `runPiped`, for a solo demo whose first typed line starts it. The pipe is slow after that line:
 * the others come all at once when the simulated cashier has scanned the whole sample.
 */
export async function runPipedDemo(server: TestApp, typed: readonly string[]) {
  const input = typedInput(typed);
  let goOn = (): void => undefined;
  const scanned = new Promise<void>((resolve) => {
    goOn = resolve;
  });
  async function* slowly(): AsyncGenerator<string, void> {
    for await (const line of input.lines) {
      yield line;
      await scanned;
    }
  }
  const terminal = await startTerminal(server, { lines: slowly(), atKeyboard: false });
  await terminal.until(() => terminal.spoken().includes(DEMO_STARTED), 'the start of the demo');
  const before = terminal.spoken().length;
  await terminal.pass(SCANNED_AFTER_MS);
  const said = terminal.spoken().slice(before);
  if (said.length > 0) throw new Error(`Said during the scans: ${said.join(' ')}`);
  goOn();
  return { terminal, input, code: await terminal.finish() };
}
