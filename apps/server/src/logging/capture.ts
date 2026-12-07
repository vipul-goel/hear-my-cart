import type { DestinationStream } from 'pino';

import { TOP_LEVEL_NUMBER_ALLOWLIST } from './redact.js';

/** An in-memory log destination: keeps every finished line, for tests and harnesses. */
export interface LineCapture {
  /** Pass this as the logger's destination. */
  readonly destination: DestinationStream;
  /** Every line written so far, each ending in a newline. */
  readonly lines: readonly string[];
  /** Every line parsed as JSON. */
  records(): Record<string, unknown>[];
  /**
   * Every line with pino's own `time` field removed, joined by newlines. The strict oracle of the
   * redaction tests: it must hold no run of four or more digits.
   */
  textWithoutTime(): string;
  /**
   * Every line with the numeric values of the allowlisted top-level fields (`time`, `durationMs`,
   * `port`) removed, joined by newlines. The oracle of every other log test: after
   * `joinSeparatedDigits`, it must hold no run of four or more digits.
   */
  textWithoutOwnedNumbers(): string;
  /**
   * Every line with the numeric values of the logger's own top-level fields
   * (LOGGER_NUMERIC_FIELDS) removed, joined by newlines. The strict keypad oracle of a test that
   * presses keys: this text must hold no keypad character at all (KEYPAD_CHARACTER), so that a
   * single key logged on a line of its own is seen. Nothing else is removed: a string, a nested
   * number and a number under any other name all stay.
   */
  textWithoutLoggerNumbers(): string;
  /** Forgets the lines written so far. */
  clear(): void;
}

/**
 * The top-level fields under which the logger and the request line write numbers of their own:
 * the level, the time, a duration, a response status and the listening port. The strict keypad
 * oracle removes a numeric value under these names and nothing else.
 */
export const LOGGER_NUMERIC_FIELDS: readonly string[] = Object.freeze([
  'level',
  'time',
  'durationMs',
  'statusCode',
  'port',
]);

/** One keypad character: a decimal digit in any script, `*` or `#`. */
export const KEYPAD_CHARACTER = /[\p{Nd}*#]/u;

/**
 * Removes JSON punctuation and whitespace that sits between two keypad characters (digits in any
 * script, `*`, `#`), so that `["4","8","1","5"]` and `4, 8, 1, 5` read as `4815`. A log oracle
 * applies this before looking for a run of four or more digits.
 */
export function joinSeparatedDigits(text: string): string {
  return text.replace(/(?<=[\p{Nd}*#])[\s"',:[\]{}]+(?=[\p{Nd}*#])/gu, '');
}

export function createLineCapture(): LineCapture {
  const lines: string[] = [];
  const records = (): Record<string, unknown>[] =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const textWithout = (keys: readonly string[]): string =>
    records()
      .map((record) => {
        const copy = { ...record };
        for (const key of keys) if (typeof copy[key] === 'number') delete copy[key];
        return JSON.stringify(copy);
      })
      .join('\n');
  return {
    destination: {
      write(line: string): void {
        lines.push(line);
      },
    },
    lines,
    records,
    textWithoutTime: () => textWithout(['time']),
    textWithoutOwnedNumbers: () => textWithout([...TOP_LEVEL_NUMBER_ALLOWLIST]),
    textWithoutLoggerNumbers: () => textWithout(LOGGER_NUMERIC_FIELDS),
    clear(): void {
      lines.length = 0;
    },
  };
}
