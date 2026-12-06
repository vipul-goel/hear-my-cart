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
  /** Forgets the lines written so far. */
  clear(): void;
}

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
    clear(): void {
      lines.length = 0;
    },
  };
}
