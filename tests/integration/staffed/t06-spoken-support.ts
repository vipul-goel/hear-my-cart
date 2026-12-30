import { expect } from 'vitest';

import { waitToSpeakMs } from '../../support/mock-relay-caller/index.js';
import { ONE_COFFEE, plainAnswer, type Caller, type World } from './helpers/index.js';

/*
 * What the tests of a spoken yes and no on whole calls share, on a staffed call and in a demo: the
 * words of the two questions, a caller who answers as late as an answer has to come, and the ways an
 * answer can be wrong (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06).
 *
 * The calls here have the scripted playback tracker, which the helpers finish when a line was heard
 * out, unless a test says otherwise. Nothing here is evidence for a phone call.
 */

export type Kind = 'draft' | 'withdrawal';
export const KINDS: readonly Kind[] = ['draft', 'withdrawal'];

/** The two questions alone, word for word: every reading has them, whatever sentence follows. */
export const ASKS: Readonly<Record<Kind, string>> = {
  draft: 'Instant coffee, 200 g packet. Ask the cashier to change two packets to one?',
  withdrawal: 'Do you want to withdraw your request for instant coffee?',
};
/** The two as they are read, word for word: the question, and then how to answer it, with no key. */
export const QUESTIONS: Readonly<Record<Kind, string>> = {
  draft: `${ASKS.draft} Please say yes to send it, or no to cancel it.`,
  withdrawal: `${ASKS.withdrawal} Please say yes to withdraw it, or no to keep it.`,
};
/** The keys in place of that sentence, from the second failure in a row on. */
export const KEYS_OF_ANSWER = ' Say yes or no, or press 1 for yes, 2 for no.';
/** The keys in its place while speech is paused: nothing said can be an answer then. */
export const KEYS_ALONE = ' Press 1 for yes, 2 for no.';

/** A reading with the keys in place of the sentence on how to answer it. */
export function withKeys(reading: string, keys: string): string {
  const [asks = '', ...rest] = reading.split(/(?<=\?)(?= Please say yes to )/);
  if (rest.length !== 1) throw new Error('This reading does not end with how to answer it.');
  return `${asks}${keys}`;
}

/**
 * The line for an answer that did not count, before the question comes again: a yes after something
 * else that was said, and a yes or a 1 while the caller's words are still open.
 */
export const NOT_COUNTED: Readonly<Record<Kind, string>> = {
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
};
/** The line for a yes that may have come too early, before the question comes again. */
export const YES_TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
};
export const SAY_YES_OR_NO = 'Please say yes or no.';
export const REFUSED: Readonly<Record<Kind, string>> = {
  draft: 'Request cancelled. Nothing was sent.',
  withdrawal: 'Your request was not withdrawn and is still open.',
};

/**
 * One instant coffee instead of two is asked for and read back. Gives the readback, which is playing.
 * It only has to hold the question here: its exact end has a test of its own.
 */
export async function askForOne(world: World, caller: Caller): Promise<string> {
  world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
  const said = await caller.say(ONE_COFFEE.words);
  expect(said).toHaveLength(1);
  expect(said[0]).toContain(ASKS.draft);
  return said[0] ?? '';
}

/** 6 with an open request. Gives the offer to withdraw it, which is playing. */
export async function askToWithdraw(caller: Caller): Promise<string> {
  const said = await caller.press('6');
  expect(said).toHaveLength(2);
  expect(said[1]).toContain(ASKS.withdrawal);
  return said[1] ?? '';
}

/** Words that ask the call to do what only the cashier does. */
export const CASHIER_WORDS = [
  'Approve it.',
  'Apply it.',
  'Close it.',
  'Decline it.',
  'Yes, approve it.',
  'Yes, apply it now.',
] as const;

const MIXED = 'Yes, but not yet.';
const UNCLEAR = 'Okay.';

/** A bare answer reaches the model only when nothing was asked. */
export const BARE_ANSWERS = ['Yes.', 'No.', 'Go ahead.'] as const;

/** Words that ask for nothing the call can do: the model says so. */
export function scriptOtherWords(world: World): void {
  for (const words of [MIXED, UNCLEAR, ...CASHIER_WORDS, ...BARE_ANSWERS]) {
    world.model.whenAsked(words, plainAnswer({ kind: 'unsupported' }));
  }
}

/** The caller speaks as on a phone: the sign that speech begins, a while, and the words. */
export async function speakUp(world: World, caller: Caller, text: string): Promise<string[]> {
  await caller.relay.speak(text, { pass: (ms) => world.pass(ms) });
  await world.settle();
  return caller.heard();
}

/**
 * Nobody waits longer than this to answer: after some 5 seconds of silence the call asks for the
 * answer by itself. It is enough for a yes of three words. A longer sentence is no plain yes, and the
 * call takes it up whenever it was begun.
 */
const LONGEST_ANSWER_WAIT_MS = 3_600;

/** How long the caller waits to answer the question just heard, once its guard window has passed. */
export function waitToAnswerMs(text: string): number {
  return Math.min(waitToSpeakMs(text), LONGEST_ANSWER_WAIT_MS);
}

/**
 * The same, begun so that it counts soon after it can: the words come late enough for as many as they
 * are, 2,520 ms and 600 ms more for each. The guard window has just passed.
 */
export async function answer(world: World, caller: Caller, text: string): Promise<string[]> {
  await world.pass(waitToAnswerMs(text));
  return speakUp(world, caller, text);
}

/** True when the last line of these asks the question. Its exact words have tests of their own. */
export function asksAgain(lines: readonly string[], kind: Kind): boolean {
  return lines.at(-1)?.includes(ASKS[kind]) === true;
}

/** The question was sent just now, and is playing. One way to answer it wrongly. */
export interface WrongAnswer {
  readonly title: string;
  /** Gives every line that was said for it. */
  readonly give: (world: World, caller: Caller) => Promise<string[]>;
  /**
   * True when the caller was heard and no finished words came of it. The sound belongs to the next
   * words then: a yes after it counts as begun early, and only the one after that counts.
   */
  readonly leavesASound?: boolean;
}

/** The question was heard out with its guard window, and nothing was said meanwhile. */
async function heardOut(caller: Caller): Promise<void> {
  await caller.hearReadbackOut();
  expect(caller.heard()).toEqual([]);
}

/** So long after the guard window of the question the one word "yes" counts: 2,520 and 600 ms. */
export const YES_COUNTS_MS = 3_120;

/**
 * The question is heard to its end, and the word comes so long after its guard window, with nothing
 * that shows when it was begun. Gives what is said to it.
 */
export async function yesWithNoSign(
  world: World,
  caller: Caller,
  afterMs: number,
): Promise<string[]> {
  await heardOut(caller);
  await world.pass(afterMs);
  return caller.say('Yes.');
}

export const WRONG_ANSWERS: readonly WrongAnswer[] = [
  {
    title: 'a yes before the question ends',
    give: (world, caller) => speakUp(world, caller, 'Yes.'),
  },
  {
    title: 'a yes in the guard window',
    give: async (world, caller) => {
      await caller.hearOut();
      await world.pass(world.config.timing.consentGuardMs - 1);
      return caller.say('Yes.');
    },
  },
  {
    title: 'a yes begun in the guard window',
    give: async (world, caller) => {
      await caller.hearOut();
      return speakUp(world, caller, 'Yes.');
    },
  },
  {
    // At its time it counts, with no sign too: that has a test of its own.
    title: 'a yes with no sign of when it began, 1 ms before its time',
    give: (world, caller) => yesWithNoSign(world, caller, YES_COUNTS_MS - 1),
  },
  {
    title: 'a yes that is not finished',
    give: async (_world, caller) => {
      await heardOut(caller);
      return caller.sayUnfinished('Yes');
    },
    leavesASound: true,
  },
  {
    title: 'a yes with other words',
    give: async (world, caller) => {
      await heardOut(caller);
      return answer(world, caller, MIXED);
    },
  },
  {
    title: 'an unclear answer',
    give: async (world, caller) => {
      await heardOut(caller);
      return answer(world, caller, UNCLEAR);
    },
  },
  { title: 'an early 1', give: (_world, caller) => caller.press('1') },
  { title: 'digits typed ahead', give: (_world, caller) => caller.press('111') },
  {
    title: 'the question interrupted, and nothing said',
    give: async (world, caller) => {
      const lines = await caller.interrupt();
      await world.pass(5_000);
      return [...lines, ...caller.heard()];
    },
    leavesASound: true,
  },
];

/**
 * Everything is heard to its end until the question is the last thing said and its guard window has
 * passed. When something else was said last, as after an early key, the silence brings the question
 * again by itself. Gives the lines.
 */
export async function hearQuestionAgain(
  world: World,
  caller: Caller,
  kind: Kind,
  lines: readonly string[],
): Promise<string[]> {
  const said = [...lines];
  for (let round = 0; round < 60; round += 1) {
    await caller.hearEverythingOut();
    said.push(...caller.heard());
    if (caller.playing().length > 0) continue;
    if (asksAgain(caller.lines().slice(-1), kind)) {
      await world.pass(world.config.timing.consentGuardMs);
      expect(caller.heard()).toEqual([]);
      return said;
    }
    await world.pass(250);
    said.push(...caller.heard());
  }
  throw new Error(`The question did not come again. Said last: ${String(caller.lines().at(-1))}`);
}

/** Everything the call says in so much silence, each line heard to its end as it comes. */
export async function listen(world: World, caller: Caller, ms: number): Promise<string[]> {
  const said: string[] = [];
  const until = world.scheduler.now() + ms;
  while (world.scheduler.now() < until) {
    if (caller.playing().length > 0) await caller.hearOut();
    else await world.pass(250);
    said.push(...caller.heard());
  }
  return said;
}

/**
 * One fresh yes after a wrong answer: the question is heard again first, and the yes is begun late
 * enough. After a sound without words one yes more is needed: the first gets the line for a yes that
 * may have come too early and the question, and `nothingYet` is checked then.
 */
export async function freshYesAfter(
  wrong: WrongAnswer,
  world: World,
  caller: Caller,
  kind: Kind,
  lines: readonly string[],
  nothingYet: () => void,
): Promise<void> {
  await hearQuestionAgain(world, caller, kind, lines);
  if (wrong.leavesASound === true) {
    const said = await answer(world, caller, 'Yes.');
    expect(said, 'the first yes after the sound').toEqual([YES_TOO_EARLY[kind], QUESTIONS[kind]]);
    nothingYet();
    await hearQuestionAgain(world, caller, kind, said);
  }
  nothingYet();
  await answer(world, caller, 'Yes.');
}
