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
/** How long after the link four words are used that came with no early sign of speech. */
const CERTAIN_MS = 4_400;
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
  it('[T15][F01] with no sign of speech: not used 1 ms before they are certain to be new, and answered from then on', async () => {
    const soon = await justLinked();
    expectNotUsed(soon, await soon.says(CERTAIN_MS - 1, CHATTER));

    const late = await justLinked();
    expectAnswered(late, await late.says(CERTAIN_MS, TOTAL_QUESTION));
    expect(linesWith(late.world.capture, NOT_USED)).toBe(0);
  });

  it('[T15][F01] with a first sign: not used when it came inside the guard window, and answered when it came at its end', async () => {
    const inside = await justLinked();
    await inside.beginsToSpeak(GUARD_MS - 1);
    expectNotUsed(inside, await inside.says(1_100, CHATTER));

    const after = await justLinked();
    await after.beginsToSpeak(GUARD_MS);
    expectAnswered(after, await after.says(1_100, TOTAL_QUESTION));
    expect(linesWith(after.world.capture, NOT_USED)).toBe(0);
  });

  it('[T15][F01] with the first sign together with the words: not used, and the same caller’s next question is answered at once', async () => {
    const on = await justLinked();
    await on.beginsToSpeak(1_098);
    expectNotUsed(on, await on.says(1_100, CHATTER));
    expectAnswered(on, await on.says(1_100, TOTAL_QUESTION));
    expect(linesWith(on.world.capture, NOT_USED)).toBe(1);
  });

  it('[T15][F01] two sentences whose words both come inside the guard window: neither is used, the caller is asked for each, and the next question is answered', async () => {
    const on = await justLinked();
    expectNotUsed(on, await on.says(100, CHATTER));
    expectNotUsed(on, await on.says(GUARD_MS - 1, CHATTER), 2);
    await on.beginsToSpeak(1_000);
    expectAnswered(on, await on.says(1_800, TOTAL_QUESTION));
    expect(linesWith(on.world.capture, NOT_USED)).toBe(2);
  });

  it('[T15][F01] with CONSENT_GUARD_MS set to 1: judged as with the 300 ms of the default', async () => {
    const inside = await justLinked(1);
    await inside.beginsToSpeak(GUARD_MS - 1);
    expectNotUsed(inside, await inside.says(1_100, CHATTER));

    const after = await justLinked(1);
    await after.beginsToSpeak(GUARD_MS);
    expectAnswered(after, await after.says(1_100, TOTAL_QUESTION));
  });
});

describe('[T15] the first words after the demo starts, on the server as it runs in production', () => {
  it('[T15][F06] words that come with no early sign are not used until they are certain to be new: the model is not asked, and then it is', async () => {
    const values = {
      accountSid: PRODUCTION_VALUES.accountSid,
      signingSecret: PRODUCTION_VALUES.authToken,
    };
    for (const [ms, asked] of [
      [CERTAIN_MS - 1, 0],
      [CERTAIN_MS, 1],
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

      await flush(call, scheduler, ms);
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
