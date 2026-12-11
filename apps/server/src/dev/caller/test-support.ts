import { AI_PROVIDERS } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';

import { MOCK_CALL_LABEL, type TextSink } from './label.js';
import { runTypedCaller } from './run.js';

/*
 * Helpers of the typed caller's tests: typed input with no terminal, a sink that keeps what is
 * printed, and a run of the console loop on a fake clock.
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

/** One run of the typed caller, as it ended. */
export interface TypedRun {
  readonly code: number;
  readonly out: TextCapture;
  readonly err: TextCapture;
  readonly input: TypedInput;
  readonly scheduler: FakeScheduler;
}

type Outcome = { readonly code: number } | { readonly error: unknown };

/** Runs the typed caller over typed lines, on a fake clock, until it returns. */
export async function runOnFakeClock(
  env: Record<string, string>,
  typed: readonly string[],
): Promise<TypedRun> {
  const scheduler = createFakeScheduler(START_MS);
  const out = textCapture();
  const err = textCapture();
  const input = typedInput(typed, () => out.text());
  const result: { outcome: Outcome | null } = { outcome: null };
  void runTypedCaller({
    env,
    lines: input.lines,
    out: out.sink,
    err: err.sink,
    services: { clock: scheduler, scheduler, random: createSeededRandom(3) },
  }).then(
    (code) => {
      result.outcome = { code };
    },
    (error: unknown) => {
      result.outcome = { error };
    },
  );
  for (let step = 0; step < 2_000 && result.outcome === null; step += 1) {
    await scheduler.advanceByAsync(50);
  }
  const finished = result.outcome;
  if (finished === null) throw new Error('the typed caller never returned');
  if ('error' in finished) throw new Error('the typed caller failed', { cause: finished.error });
  return { code: finished.code, out, err, input, scheduler };
}
