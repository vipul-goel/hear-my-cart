import { expect, onTestFinished } from 'vitest';

import { relayFrame, sentencesOf, turnPrompt } from '../../support/mock-relay-caller/index.js';
import { untilScanned } from '../solo/helpers/steps.js';
import {
  expectCleanServerLog,
  expectEveryLineObserved,
  expectEveryQuestionAnswered,
} from './helpers/checks.js';
import {
  NUMBER_A,
  ON_SCREEN,
  SENDING,
  menuActions,
  menuOpened,
  openTwoLanes,
  type Caller,
  type Cashier,
  type World,
} from './helpers/index.js';
import { startWorld, takeWorlds, type WorldOptions } from './helpers/world.js';
import { askToWithdraw, asksAgain, type Kind } from './t06-spoken-support.js';

/*
 * A question that waits for a yes, on the app the server runs, with its own composition and its own
 * playback trackers. Every message of the platform comes over the signed relay socket at a time the
 * test chooses, with about the times of live calls: each sentence is reported as it ends, the sentence
 * after the question takes 2.2 seconds, and often nothing shows that a short answer has begun but an
 * event 2 ms before its words. That a question is reported by itself when another sentence follows it
 * shows only in the times of six answers on live calls, and in no log line. Times are counted from the
 * end of the whole message.
 */

/** The new quantity in the keypad menu. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';

const OPENING_MS = 270;
const SENTENCE_MS = 1_400;
/** How long the last sentence of a message plays: the one after the question. */
export const LAST_SENTENCE_MS = 2_200;

export const GUARD_MS = 300;
/** After the moment, a plain "yes" counts from here on: 2,520 ms, and 600 ms for its one word. */
export const YES_MS = 3_120;

/** What the platform reports of a message. */
export type Reported = 'every sentence' | 'the question and the sentence after it as one';

/** The first instant at which a "yes" counts, from the end of the whole message on. */
export const YES_COUNTS_MS: Readonly<Record<Reported, number>> = {
  'every sentence': GUARD_MS + YES_MS - LAST_SENTENCE_MS,
  'the question and the sentence after it as one': GUARD_MS + YES_MS,
};

export interface Question {
  readonly world: World;
  readonly caller: Caller;
  readonly kind: Kind;
  /** The register of the caller's lane. A demo has none. */
  readonly cashier: Cashier | null;
}

const passOf =
  (world: World) =>
  (ms: number): Promise<void> =>
    world.pass(ms);

/** Everything said so far is reported as played to its end, and no more is said meanwhile. */
async function playAll({ world, caller }: Omit<Question, 'kind'>): Promise<void> {
  await caller.relay.playOut({ pass: passOf(world) });
  await world.settle();
}

/** One coffee instead of two, over the keypad menu. The readback was sent just now. */
async function askByMenu(call: Omit<Question, 'kind'>): Promise<void> {
  const { caller } = call;
  for (const [key, line] of [
    ['#', menuOpened('Instant coffee, two packets')],
    ['1', menuActions('instant coffee')],
    ['1', NEW_QUANTITY],
  ] as const) {
    expect(await caller.press(key)).toEqual([line]);
    await playAll(call);
  }
  expect(asksAgain(await caller.press('1#'), 'draft'), 'the request is read back').toBe(true);
}

/**
 * A call with the question sent just now, and nothing of it played. With `default` the server has its
 * default playback tracker, and then no request can be sent, so none can be withdrawn either.
 */
export async function questionSent(
  kind: Kind,
  { tracker = 'event', demo = false }: { tracker?: 'event' | 'default'; demo?: boolean } = {},
): Promise<Question> {
  const options = {
    app: 'failClosed',
    ...(tracker === 'event' ? { env: { PLAYBACK_TRACKER: 'event' } } : {}),
  } as const;
  const call = demo ? await demoOn(await openDemoWorld(options)) : await laneOn(options);
  expect(call.world.config.playbackTracker).toBe(tracker === 'event' ? 'event' : 'fail-closed');
  expect(call.world.config.timing.consentGuardMs).toBe(GUARD_MS);
  await askByMenu(call);
  if (kind === 'withdrawal') {
    await playAll(call);
    await call.world.pass(GUARD_MS);
    // Sent with the key, so that this rests on nothing that is tested here.
    expect(await call.caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    await playAll(call);
    await askToWithdraw(call.caller);
  }
  return { ...call, kind };
}

async function laneOn(
  options: Parameters<typeof openTwoLanes>[0],
): Promise<Omit<Question, 'kind'>> {
  const { world, a } = await openTwoLanes(options);
  const call = { world, caller: a.caller, cashier: a.cashier };
  await playAll(call);
  return call;
}

/**
 * A server for a demo. At the end it is closed and checked as every demo is: a demo has no link, so
 * the check of a staffed call that no item is named before one does not hold for it.
 */
async function openDemoWorld(options: WorldOptions): Promise<World> {
  onTestFinished(async ({ task }) => {
    for (const world of takeWorlds()) {
      await world.close();
      if (task.result?.state === 'fail') continue;
      expectEveryLineObserved(world);
      expectEveryQuestionAnswered(world);
      expectCleanServerLog(world);
    }
  });
  return startWorld(options);
}

/** A demo whose first line was heard out and whose simulated cashier has scanned every item. */
async function demoOn(world: World): Promise<Omit<Question, 'kind'>> {
  const caller = await world.dial(NUMBER_A);
  const call = { world, caller, cashier: null };
  await playAll(call);
  expect(await caller.press('1'), 'the demo starts').toHaveLength(1);
  await playAll(call);
  await untilScanned({ world }, caller);
  expect(caller.heard(), 'nothing more by itself').toEqual([]);
  return call;
}

/* ------------------------------------------------------------------------------------------ *
 * What the platform sends
 * ------------------------------------------------------------------------------------------ */

export type Frame = Readonly<Record<string, unknown>>;
export const FRAMES = {
  callerBegins: { type: 'info', name: 'clientSpeaking', value: 'on' },
  callerStops: { type: 'info', name: 'clientSpeaking', value: 'off' },
  interim: turnPrompt('ye', { last: false, turnState: 'interim' }),
  start: turnPrompt('ye', { last: false, turnState: 'start' }),
  noWords: relayFrame('promptFinal', { text: '' }),
  um: relayFrame('promptFinal', { text: 'Um.' }),
  yes: relayFrame('promptFinal', { text: 'Yes.' }),
  five: relayFrame('dtmf', { digit: '5' }),
  one: relayFrame('dtmf', { digit: '1' }),
  callStops: { type: 'info', name: 'agentSpeaking', value: 'off' },
  interrupt: relayFrame('interrupt', { spokenSoFar: 'Instant' }),
} as const satisfies Record<string, Frame>;

/** One frame, so long after the end of the whole message, or before it when it is negative. */
export interface At {
  readonly at: number;
  readonly frame: Frame;
}

const callBegins: Frame = { type: 'info', name: 'agentSpeaking', value: 'on' };
const played = (value: string): Frame => ({ type: 'info', name: 'tokensPlayed', value });

/**
 * The lines sent since `from` are played to their end, with the caller's frames in between, and each
 * later frame of the caller at its time. Gives what the call said since then.
 */
export async function play(
  { world, caller }: Question,
  callers: readonly At[],
  {
    reported = 'every sentence',
    lines = caller.relay.unheard(),
  }: { reported?: Reported; lines?: readonly string[] } = {},
): Promise<string[]> {
  const sentences = lines.flatMap(sentencesOf);
  const lengths = sentences.map((_text, index) =>
    index === sentences.length - 1 ? LAST_SENTENCE_MS : SENTENCE_MS,
  );
  let at = -lengths.reduce((sum, length) => sum + length, 0);
  const reports = [{ at, frame: callBegins }];
  const pieces = sentences.map((text, index) => {
    at += lengths[index] ?? 0;
    return { at, text };
  });
  if (reported !== 'every sentence') {
    const [last, question] = [pieces.pop(), pieces.pop()];
    if (last === undefined || question === undefined) throw new Error('Too few sentences.');
    pieces.push({ at: last.at, text: `${question.text} ${last.text}` });
  }
  reports.push(...pieces.map((piece) => ({ at: piece.at, frame: played(piece.text) })));
  reports.push({ at: 0, frame: FRAMES.callStops });

  const all = [...reports, ...callers].sort((one, other) => one.at - other.at);
  const endsAt = world.scheduler.now() + OPENING_MS - (all[0]?.at ?? 0);
  const said: string[] = [];
  for (const { at: time, frame } of all) {
    await world.pass(endsAt + time - world.scheduler.now());
    caller.relay.sendFrame(frame);
    await world.settle();
    said.push(...caller.heard());
  }
  return said;
}

/** So long passes, and then the caller's frame comes. Gives what the call said since then. */
export async function later(
  { world, caller }: Question,
  ms: number,
  frame?: Frame,
): Promise<string[]> {
  await world.pass(ms);
  if (frame !== undefined) caller.relay.sendFrame(frame);
  await world.settle();
  return caller.heard();
}

/* ------------------------------------------------------------------------------------------ *
 * What came of it
 * ------------------------------------------------------------------------------------------ */

/** Nothing was sent for a request, and the one request of an offer to withdraw is still open. */
export function expectNothingDone({ world, cashier, kind }: Question, after: string): void {
  if (cashier === null) throw new Error('A demo shows its cards to nobody here.');
  const cards = kind === 'draft' ? 0 : 1;
  expect(cashier.framesOf('Card'), after).toHaveLength(cards);
  expect(world.services.requests.openCards(cashier.lane), after).toHaveLength(cards);
}

/** One card in all on the cashier's screen: it is open now, or the open one was withdrawn. */
export function expectDoneOnce({ world, cashier, kind }: Question, after: string): void {
  if (cashier === null) throw new Error('A demo shows its cards to nobody here.');
  expect(cashier.framesOf('Card'), after).toHaveLength(1);
  const open = kind === 'draft' ? 1 : 0;
  expect(world.services.requests.openCards(cashier.lane), after).toHaveLength(open);
  if (kind === 'withdrawal') expect(cashier.card().status).toBe('WITHDRAWN');
}
