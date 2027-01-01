import { expect } from 'vitest';

import { playingMs, type Caller } from '../../staffed/helpers/caller.js';
import { reviewTotal, reviewTotalPaused } from '../../staffed/helpers/words.js';
import type { World } from '../../staffed/helpers/world.js';

/*
 * The closing quiet of a demo: after the review total and the offer to read every item come about
 * ten seconds of quiet (`SOLO_END_QUIET_MS`), and the call ends.
 *
 * The quiet counts from when the total and the offer have been spoken. The platform does not say
 * when speech ends, so the server goes by an estimate, which these tests neither know nor import.
 * They hold the end between two bounds that leave room for any estimate of real speech:
 *
 * - Not before `earliestEndMs`. A voice says no more than four words a second, where quick speech
 *   has about three. So the line takes at least that long, and the whole quiet comes after it. It is
 *   never before `playingMs` either, at two words a second and one second to start: until then a
 *   slow voice can still be saying the total.
 * - By `latestEndMs`. At one word a second, half the speed of that slow voice, and five seconds to
 *   start, the line is over, and so is the quiet after it.
 */
const FASTEST_WORD_MS = 250;
const SLOWEST_WORD_MS = 1_000;
const SLOWEST_START_MS = 5_000;
/** How closely the end of a call is found. */
export const STEP_MS = 250;

const wordsIn = (line: string): number => line.trim().split(/\s+/u).length;

/** Until this long after the line was sent, the call cannot have ended. */
export function earliestEndMs(world: World, line: string): number {
  const spoken = wordsIn(line) * FASTEST_WORD_MS;
  return Math.max(playingMs(line), spoken + world.config.timing.soloEndQuietMs);
}

/** This long after the line was sent, the call has ended, if the caller stayed quiet. */
export function latestEndMs(world: World, line: string): number {
  const spoken = SLOWEST_START_MS + wordsIn(line) * SLOWEST_WORD_MS;
  return spoken + world.config.timing.soloEndQuietMs;
}

/**
 * Presses 8 or 7 and gives the one line said for it: the review total, which ends with the offer to
 * read every item, or, while speech is paused, with the key that says it again.
 */
export async function pressForReview(
  caller: Caller,
  key: '7' | '8',
  totalPaise: number,
  speech: 'on' | 'paused' = 'on',
): Promise<string> {
  const line = speech === 'paused' ? reviewTotalPaused(totalPaise) : reviewTotal(totalPaise);
  expect(await caller.press(key), `the review total for ${key}`).toEqual([line]);
  return line;
}

/**
 * The review total `line` was sent just now, and the caller stays quiet. The call says nothing and
 * does not end before the first bound, and has ended by the second. Gives the time from the line to
 * the end: the call was still up, and had said nothing, `STEP_MS` before it.
 */
export async function expectQuietEnd(world: World, caller: Caller, line: string): Promise<number> {
  const earliest = earliestEndMs(world, line);
  await caller.hearOut();
  await world.pass(earliest - playingMs(line));
  expect(
    caller.ended(),
    'it ends neither while the total can be playing nor in the quiet after',
  ).toBe(false);
  expect(caller.heard(), 'the quiet is quiet').toEqual([]);
  let passed = earliest;
  while (!caller.ended() && passed < latestEndMs(world, line)) {
    await world.pass(STEP_MS);
    passed += STEP_MS;
    if (!caller.ended()) expect(caller.heard(), 'nothing is said before the end').toEqual([]);
  }
  expect(caller.ended(), 'it ends once the caller has been quiet').toBe(true);
  return passed;
}

/** The type of every message the server sent on this call, in order. */
function typesSent(caller: Caller): unknown[] {
  return caller.relay
    .messages()
    .map((message) =>
      typeof message === 'object' && message !== null
        ? (message as { readonly type?: unknown }).type
        : message,
    );
}

/**
 * The server has just ended the call: it said its closing words first, one line with no amount and
 * nothing about a payment, whose wording the documents leave open, and it sent nothing after the end.
 * Hears the words out, which closes the call.
 */
export async function expectClosingWords(world: World, caller: Caller): Promise<void> {
  expect(caller.ended(), 'the server ended the call').toBe(true);
  const closing = caller.heard();
  expect(closing, 'one line is said before the end').toHaveLength(1);
  const [words = ''] = closing;
  expect(words.trim(), 'it has words').not.toBe('');
  expect(words).not.toMatch(/\bpaid\b|\bpayment\b|\brupees?\b/i);
  await caller.hearOut();
  await world.pass(world.config.timing.soloEndQuietMs);
  expect(caller.heard(), 'nothing is said after the end').toEqual([]);
  const types = typesSent(caller);
  expect(types.indexOf('end'), 'the end is the last message').toBe(types.length - 1);
  expect(caller.relay.closeInfo(), 'the call is closed').not.toBeNull();
}

/** Twice the longest time in which a quiet call ends has passed since `line`, and it is still up. */
export async function expectNoEnd(world: World, caller: Caller, line: string): Promise<void> {
  await world.pass(2 * latestEndMs(world, line));
  expect(caller.ended(), 'the call goes on').toBe(false);
  expect(caller.relay.closeInfo(), 'the call goes on').toBeNull();
}
