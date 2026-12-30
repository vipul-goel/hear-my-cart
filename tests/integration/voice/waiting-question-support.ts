import { expect } from 'vitest';

import {
  ON_SCREEN,
  SENDING,
  menuActions,
  menuOpened,
  openTwoLanes,
  type Party,
  type World,
} from '../staffed/helpers/index.js';
import { askForOne, askToWithdraw, asksAgain, type Kind } from '../staffed/t06-spoken-support.js';
import { giveSign, sendWords, type Sign } from './start-of-speech-support.js';

/*
 * A linked call with a question that waits for its yes: a request to send, or an offer to withdraw
 * the one that is open. The lines of the call end when the test says so (`scripted`), or when the
 * platform's own events say so (`event`). Every message comes over the signed relay socket, and time
 * passes only when the test lets it.
 */

/** The guard window after a question, by default. */
export const GUARD_MS = 300;
/** A beginning counts from here on, so long after the guard window. */
export const WINDOW_AT_LEAST_MS = 300;
/** Other words that came sooner than this before a yes leave it open when the yes was begun. */
export const HANDED_OVER_MS = 2_520;
/**
 * The one word "yes" counts from here on, so long after the guard window: 2,520 and 600 ms. No report
 * that the caller began to speak is needed.
 */
export const YES_COUNTS_MS = 3_120;

/** The two reports that a caller began to speak. */
export const REPORTS = ['speaking', 'turnStart'] as const satisfies readonly Sign[];
export type Report = (typeof REPORTS)[number];

export const TRACKERS = ['scripted', 'event'] as const;

export interface WaitingCall {
  readonly tracker: (typeof TRACKERS)[number];
  readonly kind: Kind;
  readonly world: World;
  readonly party: Party;
}

/**
 * What is said now is heard to its end. No guard window has passed. Gives what is said meanwhile. The
 * platform's events report every sentence by itself, or with `questionsWithNext` a question and the
 * sentence after it as one.
 */
export async function playOut(call: WaitingCall, questionsWithNext = false): Promise<string[]> {
  const { tracker, world, party } = call;
  const { caller } = party;
  if (tracker === 'scripted') await caller.hearOut();
  else if (caller.relay.unheard().length > 0) {
    await caller.relay.playOut({ pass: (ms) => world.pass(ms), questionsWithNext });
  }
  await world.settle();
  return caller.heard();
}

/** A linked call whose question was sent to the caller and is not over yet. */
export async function questionAsked(
  tracker: WaitingCall['tracker'],
  kind: Kind,
): Promise<WaitingCall> {
  const { world, a } = await openTwoLanes(
    tracker === 'scripted' ? {} : { app: 'failClosed', env: { PLAYBACK_TRACKER: 'event' } },
  );
  const call: WaitingCall = { tracker, kind, world, party: a };
  const { caller } = a;
  if (tracker === 'scripted') {
    await askForOne(world, caller);
  } else {
    // The model of this app is not scripted, so the request comes from the keypad menu.
    await playOut(call);
    expect(await caller.press('#')).toEqual([menuOpened('Instant coffee, two packets')]);
    await playOut(call);
    expect(await caller.press('1')).toEqual([menuActions('instant coffee')]);
    await playOut(call);
    expect(await caller.press('1')).toHaveLength(1);
    await playOut(call);
    expect(asksAgain(await caller.press('1#'), 'draft')).toBe(true);
  }
  if (kind === 'withdrawal') {
    expect(await playOut(call)).toEqual([]);
    await world.pass(GUARD_MS);
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    await playOut(call);
    await askToWithdraw(caller);
  }
  return call;
}

/**
 * The question is heard to its end, and its guard window passes: the moment is now. The question's own
 * end is not reported by itself, so that its time counts from the end of the whole message with either
 * tracker. What counts when it is reported has its tests in tests/integration/staffed.
 */
export async function toTheMoment(call: WaitingCall): Promise<void> {
  expect(await playOut(call, true), 'nothing is said as the question ends').toEqual([]);
  await call.world.pass(GUARD_MS);
  expect(call.party.caller.heard()).toEqual([]);
}

/** A call whose question was heard to its end, with its guard window over just now. */
export async function atTheMoment(
  tracker: WaitingCall['tracker'],
  kind: Kind,
): Promise<WaitingCall> {
  const call = await questionAsked(tracker, kind);
  await toTheMoment(call);
  return call;
}

export interface Said {
  readonly text?: string;
  readonly signs: readonly { readonly sign: Sign; readonly at: number }[];
  readonly wordsAt: number;
}

/** The signs and then the words, each at its time from now on. Gives what the call says to them. */
export async function sayAt(
  { world, party: { caller } }: WaitingCall,
  { text = 'Yes.', signs, wordsAt }: Said,
): Promise<string[]> {
  const from = world.now();
  const reach = (at: number): Promise<void> => world.pass(from + at - world.now());
  for (const { sign, at } of signs) {
    await reach(at);
    await giveSign(world, caller, sign);
  }
  await reach(wordsAt);
  return sendWords(world, caller, text);
}

/** Nothing was sent for a request, and the one request of an offer to withdraw is still open. */
export function expectNothingDone(
  { kind, world, party: { cashier } }: WaitingCall,
  after: string,
): void {
  const cards = kind === 'draft' ? 0 : 1;
  expect(cashier.framesOf('Card'), after).toHaveLength(cards);
  expect(world.services.requests.openCards(cashier.lane), after).toHaveLength(cards);
}

/** The request was sent exactly once, or the open one was withdrawn. */
export function expectDoneOnce({ kind, world, party: { cashier } }: WaitingCall): void {
  expect(cashier.framesOf('Card')).toHaveLength(1);
  const open = kind === 'draft' ? 1 : 0;
  expect(world.services.requests.openCards(cashier.lane)).toHaveLength(open);
  if (kind === 'withdrawal') expect(cashier.card().status).toBe('WITHDRAWN');
}

/** What the log says of the caller's answers to the question, as its fixed words. */
export function answersOf({ world, party }: WaitingCall): string[] {
  return world.capture
    .records()
    .filter(
      (record) => record.call === party.caller.handle && 'answer' in record && 'result' in record,
    )
    .map(({ answer, result }) => `${String(answer)}: ${String(result)}`);
}
