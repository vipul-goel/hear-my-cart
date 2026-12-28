import { expect } from 'vitest';

import { CODE, callsOf, inCodeEntry, type PairingCall } from './pairing-support.js';

/*
 * What the specifications of a spoken pairing code share. No line is compared word for word: the
 * checks are of what a line does, that is the digits it says and whether it asks for the whole code
 * or names a key.
 */

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

/** Digits as a caller says them one by one: "two three one". */
export function inWords(digits: string): string {
  return [...digits].map((digit) => WORDS[Number(digit)] ?? '').join(' ');
}

/** The first and the last three digits of the right code, as the caller says them. */
export const LEFT = inWords(CODE.slice(0, 3));
export const RIGHT = inWords(CODE.slice(3));
export const WHOLE = inWords(CODE);

/** One thing the caller does, or time that passes. */
export type Step =
  { readonly say: string } | { readonly press: string } | { readonly wait: number };

export const say = (text: string): Step => ({ say: text });
export const press = (keys: string): Step => ({ press: keys });
export const wait = (ms: number): Step => ({ wait: ms });

/** Does the steps one after another, with no time between them, and gives what is said to each. */
export async function doSteps({ h }: PairingCall, steps: readonly Step[]): Promise<string[][]> {
  const answers: string[][] = [];
  for (const step of steps) {
    if ('say' in step) h.speak(step.say);
    if ('press' in step) h.press(step.press);
    await h.settle('wait' in step ? step.wait : 0);
    answers.push([...h.fresh()]);
  }
  return answers;
}

/** A call in the code entry, reached with 2, and then the steps. */
export async function codeEntryAfter(steps: readonly Step[]): Promise<{
  readonly call: PairingCall;
  readonly answers: string[][];
}> {
  const call = await inCodeEntry();
  return { call, answers: await doSteps(call, steps) };
}

/** Everything that was looked up or answered in the pairing, in order. */
export function expectPairingCalls(call: PairingCall, expected: readonly string[]): void {
  expect(callsOf(call.fakes), 'the pairing calls').toEqual(expected);
  expect(call.h.intents.calls, 'the model calls').toBe(0);
}

/** The call is linked to nothing and has used so many attempts. */
export function expectAttempts({ fakes }: PairingCall, failedAttempts: number): void {
  expect(fakes.session.standing(), 'the call').toEqual({ state: 'unpaired', failedAttempts });
}

/** Some line asks for the whole code. */
export function expectAsksForCode(lines: readonly string[]): void {
  expect(lines.join(' '), 'the whole code is asked for').toMatch(/\b(?:six|code)\b/i);
}

/** The last line is the question about the lane of the right code, and names no key. */
export function expectLaneAsked({ fakes }: PairingCall, lines: readonly string[]): void {
  const line = lines.at(-1) ?? '';
  expect(line).toContain('Lane K');
  expect(line).toContain(fakes.catalog.store.name);
  expect(line.trim()).toMatch(/\?$/);
  expect(line).not.toMatch(/\b(?:press|keypad|star|hash)\b/i);
}
