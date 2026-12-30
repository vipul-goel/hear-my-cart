import { afterEach, describe, expect, it } from 'vitest';

import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { closeAllTestApps } from '../../support/harness.js';
import {
  APPLIED,
  CONNECTED,
  NUMBER_A,
  TOTAL_A,
  openWorld,
  totalLine,
  type Caller,
  type World,
} from '../staffed/helpers/index.js';
import {
  DIGIT_CALL_SID,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  expectCleanLog,
  flush,
  linesWith,
  voiceTestApp,
} from './voice-call.js';

/*
 * The first words after the link, by the time at which they come (docs/FEATURES.md, section 8
 * "Before pairing"; docs/TEST_PLAN.md, T15), on calls to the server as it is put together to run:
 * its own wiring, configuration and defaults, with nothing handed in but the clock. Every message
 * is sent as it is, with the time between messages written out here.
 */

const SAY_AGAIN = 'I did not catch that. Please say it again.';
const SAY_AGAIN_WITH_KEYS =
  'I did not catch that. Press the hash key for the keypad menu, or 0 for help.';
/** Four words, as many as the total question has. No fixed line of a log holds the unusual ones. */
const CHATTER = 'marmalade with two gherkins';
const TOTAL_QUESTION = 'What is my total?';
/** Longer than anybody needs to say four words. It shows nothing of when they were begun. */
const LONG_MS = 4_400;
/** Words that came so long after the link show that the next words began after it. */
const HANDED_OVER_MS = 2_520;
/** Four words whose beginning was reported in time are used from here on: 2,520 and 4 times 600 ms. */
const COUNTS_MS = 4_920;
/** The guard window as it is by default. */
const GUARD_MS = 300;

/** The message of the one log line that every question to the language model leaves. */
const ASKED = 'intent proposal';
/** The message of the one log line that unused words leave. */
const NOT_USED = 'words begun before the basket were not used';

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
});

interface JustLinked {
  readonly world: World;
  readonly caller: Caller;
  /** So many milliseconds after the link: the event that the caller began to speak. */
  beginsToSpeak(ms: number): Promise<void>;
  /** So many milliseconds after the link: a final prompt. Gives the lines that come at once. */
  says(ms: number, words: string): Promise<string[]>;
}

/**
 * A call to the real server that a cashier has accepted this moment. Without a guard window the
 * server has its default.
 */
async function justLinked(guardMs?: number): Promise<JustLinked> {
  const world = await openWorld({
    app: 'failClosed',
    ...(guardMs === undefined ? {} : { env: { CONSENT_GUARD_MS: String(guardMs) } }),
  });
  expect(world.config.timing.consentGuardMs).toBe(guardMs ?? GUARD_MS);
  const cashier = await world.openLane();
  const caller = await world.dial(NUMBER_A);
  await caller.press('2');
  expect(await cashier.issueCode()).toEqual(APPLIED);
  await caller.press(cashier.code());
  await caller.press('1');
  const link = world.scheduler.now();
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  expect(caller.heard()).toEqual([CONNECTED]);
  expect(world.scheduler.now(), 'no time has passed since the link').toBe(link);
  const until = (ms: number): Promise<void> => world.passUntil(link + ms);
  return {
    world,
    caller,
    async beginsToSpeak(ms) {
      await until(ms);
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
      await world.settle();
    },
    async says(ms, words) {
      await until(ms);
      caller.relay.say(words);
      await world.settle();
      return caller.heard();
    },
  };
}

/**
 * The caller was asked to say it again, or heard of the keypad when it was not the first time in a
 * row, and the words went neither to the model nor to the log.
 */
function expectNotUsed({ world }: JustLinked, lines: readonly string[], times = 1): void {
  expect(lines).toEqual([times === 1 ? SAY_AGAIN : SAY_AGAIN_WITH_KEYS]);
  expect(linesWith(world.capture, ASKED), 'questions to the model').toBe(0);
  expect(linesWith(world.capture, NOT_USED)).toBe(times);
  expect(world.capture.lines.join('')).not.toMatch(/marmalade|gherkins/i);
}

/** The question was put to the model and answered. */
function expectAnswered({ world }: JustLinked, lines: readonly string[]): void {
  expect(lines).toEqual([totalLine(TOTAL_A)]);
  expect(linesWith(world.capture, ASKED), 'questions to the model').toBe(1);
}

describe('[T15] the first words after the link, on the server as it runs', () => {
  it('[T15][F01] with no sign of speech: not used 4,399 ms after the link, nor 4,400 ms, nor a minute after it', async () => {
    for (const ms of [LONG_MS - 1, LONG_MS, 60_000]) {
      const on = await justLinked();
      expectNotUsed(on, await on.says(ms, CHATTER));
      // They came late enough to show that the next words, at once, are new.
      expectAnswered(on, await on.says(ms, TOTAL_QUESTION));
    }
  });

  it('[T15][F01] with a first sign: not used when it came inside the guard window, and answered when it came at its end', async () => {
    const inside = await justLinked();
    await inside.beginsToSpeak(GUARD_MS - 1);
    expectNotUsed(inside, await inside.says(COUNTS_MS, CHATTER));

    const after = await justLinked();
    await after.beginsToSpeak(GUARD_MS);
    expectAnswered(after, await after.says(COUNTS_MS, TOTAL_QUESTION));
    expect(linesWith(after.world.capture, NOT_USED)).toBe(0);
  });

  it('[T15][F01] with a first sign at the end of the guard window, and four words 1.1 s after the link or a millisecond before 4.92 s: not used', async () => {
    for (const ms of [1_100, COUNTS_MS - 1]) {
      const on = await justLinked();
      await on.beginsToSpeak(GUARD_MS);
      expectNotUsed(on, await on.says(ms, CHATTER));
    }
  });

  it('[T15][F01] with the first sign together with the words: not used, and the same caller’s next question is answered at once only when these came 2,520 ms or more after the link', async () => {
    const soon = await justLinked();
    await soon.beginsToSpeak(1_098);
    expectNotUsed(soon, await soon.says(1_100, CHATTER));
    expectNotUsed(soon, await soon.says(1_100, TOTAL_QUESTION), 2);

    const late = await justLinked();
    await late.beginsToSpeak(HANDED_OVER_MS - 2);
    expectNotUsed(late, await late.says(HANDED_OVER_MS, CHATTER));
    expectAnswered(late, await late.says(HANDED_OVER_MS, TOTAL_QUESTION));
    expect(linesWith(late.world.capture, NOT_USED)).toBe(1);
  });

  it('[T15][F01] two sentences whose words both come inside the guard window: neither is used, the caller is asked for each, and the next question is answered', async () => {
    const on = await justLinked();
    expectNotUsed(on, await on.says(100, CHATTER));
    expectNotUsed(on, await on.says(GUARD_MS - 1, CHATTER), 2);
    // The caller hears the line out, and begins 2,520 ms or more after the words before.
    await on.beginsToSpeak(3_000);
    expectAnswered(on, await on.says(COUNTS_MS, TOTAL_QUESTION));
    expect(linesWith(on.world.capture, NOT_USED)).toBe(2);
  });

  it('[T15][F01] with CONSENT_GUARD_MS set to 1: judged as with the 300 ms of the default', async () => {
    const inside = await justLinked(1);
    await inside.beginsToSpeak(GUARD_MS - 1);
    expectNotUsed(inside, await inside.says(COUNTS_MS, CHATTER));

    const after = await justLinked(1);
    await after.beginsToSpeak(GUARD_MS);
    expectAnswered(after, await after.says(COUNTS_MS, TOTAL_QUESTION));
  });
});

describe('[T15] the first words after the demo starts, on the server as it runs in production', () => {
  it('[T15][F06] words that come with no early sign are not used however late they come: the model is not asked; with a report that the caller began in time, it is', async () => {
    const values = {
      accountSid: PRODUCTION_VALUES.accountSid,
      signingSecret: PRODUCTION_VALUES.authToken,
    };
    for (const [ms, reported, asked] of [
      [LONG_MS - 1, false, 0],
      [LONG_MS, false, 0],
      [60_000, false, 0],
      [COUNTS_MS - 1, true, 0],
      [COUNTS_MS, true, 1],
    ] as const) {
      const { origin, config, capture, scheduler } = await voiceTestApp({
        env: productionSource(),
      });
      expect(config.mode).toBe('production');
      const caller = callerFor(origin, values, { callSid: DIGIT_CALL_SID });
      await caller.dial();
      const call = await caller.connect();
      await flush(call, scheduler);
      call.press('1');
      await flush(call, scheduler);
      const before = call.utterances().length;
      expect(before, 'the welcome and the start of the demo').toBe(2);

      await flush(call, scheduler, ms - 1_000);
      if (reported) call.sendInfo({ name: 'clientSpeaking', value: 'on' });
      await flush(call, scheduler, 1_000);
      call.say(CHATTER);
      // Long enough for a question to the model to come to its end: tests reach no network.
      await flush(call, scheduler, 10_000);
      expect(linesWith(capture, ASKED), `questions to the model, after ${String(ms)} ms`).toBe(
        asked,
      );
      expect(linesWith(capture, NOT_USED)).toBe(1 - asked);
      const lines = call.utterances().slice(before);
      expect(lines.includes(SAY_AGAIN), 'asked to say it again').toBe(asked === 0);
      expect(lines.length, 'the caller is answered').toBeGreaterThan(0);
      expectCleanLog(capture, ['marmalade', 'gherkins', values.accountSid, values.signingSecret]);
    }
  });
});
