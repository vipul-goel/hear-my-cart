import { expect } from 'vitest';

import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type Confirmation,
  type EventPlaybackTracker,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
} from '../../../src/voice/session/index.js';
import { turnPrompt } from '../../../../../tests/support/mock-relay-caller/frames.js';
import { lateEnoughMs } from '../../../../../tests/support/mock-relay-caller/speech.js';
import {
  GUARD_MS,
  NOT_COUNTED_LINES,
  TOO_EARLY_LINES,
  arrive,
  buildWith,
  callerSpeaks,
  cutOff,
  draftRequest,
  finishReadback,
  openConfirmation,
  pendingOf,
  receive,
  settle,
  target,
  withdrawalRequest,
  wordsFrame,
  type Harness,
  type Target,
  type WireFrame,
} from './consent-harness.js';

/*
 * What the tests of a spoken yes or no at the consent gate share. Each call is a real session and a
 * real consent gate whose session reads answers with the list the server uses, with a flow that only
 * records. Every message comes as a frame of the relay socket. Times are counted from the moment the
 * gate armed. The numbers of the rule about when an utterance began are written out here, so that
 * another value in the server fails these tests.
 */

export type Kind = 'draft' | 'withdrawal';
export const KINDS: readonly Kind[] = ['draft', 'withdrawal'];

/** What is read back. The words name no key, and end with the question. */
export const READBACKS: Readonly<Record<Kind, string>> = {
  draft: 'Made-up packet of tea. Ask the cashier to take it off?',
  withdrawal: 'Do you want to take back your made-up request?',
};

export interface Asked<Tracker extends PlaybackTracker> {
  readonly h: Harness<Tracker>;
  readonly kind: Kind;
  readonly opened: Confirmation;
  readonly target: Target;
}

function askOn<Tracker extends PlaybackTracker>(h: Harness<Tracker>, kind: Kind): Asked<Tracker> {
  const current = target();
  const spec = { readback: READBACKS[kind], target: current };
  const opened = openConfirmation(h, (clock) =>
    kind === 'draft' ? draftRequest(clock, spec) : withdrawalRequest(clock, spec),
  );
  expect(h.port.texts()).toEqual([READBACKS[kind]]);
  return { h, kind, opened, target: current };
}

/** The question is asked, on a call where the test says when a line has finished playing. */
export function askScripted(kind: Kind): Asked<ScriptedPlaybackTracker> {
  return askOn(
    buildWith(() => createScriptedPlaybackTracker(), { readsAnswers: true }),
    kind,
  );
}

/** The question is asked, on a call where the platform's events say when a line has finished. */
export function askOnEvents(kind: Kind): Asked<EventPlaybackTracker> {
  return askOn(
    buildWith((deps) => createEventPlaybackTracker(deps), { readsAnswers: true }),
    kind,
  );
}

/** The question is asked, on a call that never knows whether a line has finished playing. */
export function askUnknown(kind: Kind): Asked<PlaybackTracker> {
  return askOn(
    buildWith(() => createFailClosedPlaybackTracker(), { readsAnswers: true }),
    kind,
  );
}

/** A question whose gate armed at this very instant, `armedAt`. */
export interface Armed extends Asked<ScriptedPlaybackTracker> {
  readonly armedAt: number;
}

/** The question finishes playing now, and the guard window passes to its last instant. */
export function armNow(asked: Asked<ScriptedPlaybackTracker>): Armed {
  const { h } = asked;
  finishReadback(h);
  h.scheduler.advanceBy(GUARD_MS - 1);
  expect(pendingOf(h).state, 'inside the guard window').toBe('reading');
  h.scheduler.advanceBy(1);
  expect(pendingOf(h).state, 'as the guard window ends').toBe('armed');
  return { ...asked, armedAt: h.scheduler.now() };
}

export function armed(kind: Kind): Armed {
  return armNow(askScripted(kind));
}

/**
 * The signs of a caller who speaks. Each can show that an utterance was begun too early, and none is
 * needed for a yes to count.
 */
export const SIGN_FRAMES = {
  turnStart: turnPrompt('ye', { last: false, turnState: 'start' }),
  turnInterim: turnPrompt('ye', { last: false, turnState: 'interim' }),
  turnEnd: turnPrompt('ye', { last: false, turnState: 'end' }),
  turnUnknown: turnPrompt('ye', { last: false, turnState: 'started' }),
  speaking: callerSpeaks('on'),
  stopped: callerSpeaks('off'),
  unreadable: callerSpeaks('started'),
  partial: wordsFrame('ye', false),
  interrupt: cutOff(),
} as const satisfies Record<string, WireFrame>;
export type SignName = keyof typeof SIGN_FRAMES;

/** Moves the clock to `ms` after the gate armed. */
export function moveTo(call: Armed, ms: number): void {
  const left = call.armedAt + ms - call.h.scheduler.now();
  if (left < 0) throw new Error('That time has passed.');
  call.h.scheduler.advanceBy(left);
}

export interface Said {
  readonly text?: string;
  /** When the words come, counted from the moment the gate armed. */
  readonly wordsAt: number;
  readonly signs?: readonly { readonly sign: SignName; readonly at: number }[];
}

/** One utterance: its signs, and then its words, each at its time. */
export function say(call: Armed, { text = 'Yes.', wordsAt, signs = [] }: Said): void {
  for (const { sign, at } of signs) {
    moveTo(call, at);
    receive(call.h, SIGN_FRAMES[sign]);
  }
  moveTo(call, wordsAt);
  receive(call.h, wordsFrame(text));
}

/** A report of a beginning tells nothing when it comes closer to the words than this. */
export const KNOWN_LEAD_MS = 50;
/** How long a caller speaks here: longer than a sign must come before the words to show a start. */
export const SPOKEN_MS = 550;

/** The first instant, after the gate armed, at which a report of a beginning counts. */
export const FIRST_START_MS = 300;

/** Other words that came sooner than this before a yes leave it open when the yes was begun. */
export const HANDED_OVER_MS = 2_520;

/**
 * So long after the gate armed, a "yes" counts at the earliest: the time of `HANDED_OVER_MS`, and 600
 * milliseconds for the one word. No report of its beginning is needed besides.
 */
export const YES_COUNTS_MS = 3_120;

/** The first instant from now on at which these words can be begun so that they count. */
function firstStart(call: Armed, text: string): number {
  const at = call.h.scheduler.now() - call.armedAt;
  return Math.max(FIRST_START_MS, at, lateEnoughMs(text) - SPOKEN_MS);
}

/** The caller begins a "yes" as soon as one can count, or now if that is over, and speaks a while. */
export function speaksUpToWords(call: Armed): void {
  moveTo(call, firstStart(call, 'Yes.'));
  receive(call.h, SIGN_FRAMES.speaking);
  call.h.scheduler.advanceBy(SPOKEN_MS);
}

/** An utterance that began as soon as one can count, `later` milliseconds after that instant. */
export function sayInTime(call: Armed, text = 'Yes.', later = 0): void {
  const startsAt = firstStart(call, text) + later;
  say(call, {
    text,
    signs: [{ sign: 'speaking', at: startsAt }],
    wordsAt: startsAt + SPOKEN_MS,
  });
}

/** The results of every spoken answer the flow was told of, in order. */
export function resultsOf({ h }: Asked<PlaybackTracker>): string[] {
  return h.flow.gateAnswers.map(({ result }) => result);
}

/** Nothing was sent or withdrawn, and the same question still waits. */
export function expectStillAsked({ h, opened }: Asked<PlaybackTracker>): void {
  expect(h.flow.consents, 'nothing was confirmed').toEqual([]);
  expect(h.flow.endings, 'nothing has ended').toEqual([]);
  expect(pendingOf(h).id).toBe(opened.id);
}

/** Confirmed exactly once, and nothing pending any more. */
export function expectConfirmedOnce({ h, opened }: Asked<PlaybackTracker>): void {
  expect(h.flow.consents.map(({ id }) => id)).toEqual([opened.id]);
  expect(h.flow.endings).toEqual([]);
  expect(h.session.gate.pending()).toBeNull();
}

/** The results of a yes that may have come too early. Such a yes has a line of its own. */
const MAY_BE_TOO_EARLY: readonly string[] = ['began-early', 'start-unknown', 'not-armed'];

/**
 * The yes just said did not count: the flow was told why, the model's side of the call heard
 * nothing, and the caller hears why and the question again. Only that new reading can arm the gate.
 */
export function expectAskedAgain(
  asked: Asked<PlaybackTracker>,
  result: string,
  from: number,
  line: string = (MAY_BE_TOO_EARLY.includes(result) ? TOO_EARLY_LINES : NOT_COUNTED_LINES)[
    asked.kind
  ],
): void {
  const { h, kind, opened } = asked;
  settle(h);
  expect(resultsOf(asked).at(-1)).toBe(result);
  expectStillAsked(asked);
  expect(h.flow.speeches, 'the words are worked out by nobody').toEqual([]);
  expect(h.port.texts(from)).toEqual([line, READBACKS[kind]]);
  const pending = pendingOf(h);
  expect(pending.state, 'only the new reading can arm the gate').toBe('reading');
  expect(pending.interruptions, 'no interrupted reading').toBe(opened.interruptions);
  expect(pending.expiresAt, 'the same time to answer').toBe(opened.expiresAt);
}

/** Frames that arrive in one instant, with nothing the call says to them sent in between. */
export function arriveTogether(h: Harness<PlaybackTracker>, ...frames: WireFrame[]): void {
  for (const frame of frames) arrive(h, frame);
  settle(h);
}
