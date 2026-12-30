import { probeConsentReadback, probeConsentResult } from '@hear-my-cart/server/voice/templates';
import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../support/harness.js';
import { turnPrompt, waitToSpeakMs } from '../../support/mock-relay-caller/index.js';
import {
  ON_SCREEN,
  SENDING,
  openTwoLanes,
  type Party,
  type World,
} from '../staffed/helpers/index.js';
import { QUESTIONS, YES_TOO_EARLY, askForOne, asksAgain } from '../staffed/t06-spoken-support.js';
import { giveSign, sendWords, type Sign } from './start-of-speech-support.js';
import {
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  flush,
  linesWith,
  localVoiceEnv,
  voiceTestApp,
} from './voice-call.js';

/*
 * When a spoken yes was begun, over the relay socket (docs/TEST_PLAN.md, T06; docs/FEATURES.md,
 * section 6.5). Every sign of speech and every word is sent at a time the test chooses, counted from
 * the moment at which a 1 would first count: the question was heard to its end, and its guard window
 * has passed. A yes counts only when its word comes 3,120 ms after that moment or later, and no sign of
 * speech came before the moment or in the first 300 ms after it. That rests on an assumption: that from
 * the beginning of an utterance to its words the platform needs no longer than 2,520 ms and 600 ms for
 * each word. No report of the beginning is needed. Then what the log says of the answers. The playback
 * tracker is the scripted one.
 */

/** A beginning counts from here on, so long after the moment. */
const WINDOW_AT_LEAST_MS = 300;
/** A report closer to the words than this comes together with them, as on most live calls. */
const KNOWN_START_LEAD_MS = 50;

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
});

interface Asked {
  readonly world: World;
  readonly party: Party;
}

/** The question was heard to its end and its guard window has passed just now: the moment. */
async function atTheMoment(): Promise<Asked> {
  const { world, a } = await openTwoLanes();
  await askForOne(world, a.caller);
  await a.caller.hearReadbackOut();
  expect(a.caller.heard()).toEqual([]);
  return { world, party: a };
}

interface Yes {
  readonly title: string;
  readonly signs: readonly { readonly sign: Sign; readonly at: number }[];
  readonly wordsAt: number;
}

/** Gives the signs and then the words, each at its time from the moment. */
async function sayYes({ world, party: { caller } }: Asked, yes: Yes): Promise<string[]> {
  let now = 0;
  const reach = async (at: number): Promise<void> => {
    if (at > now) await world.pass(at - now);
    now = at;
  };
  for (const { sign, at } of yes.signs) {
    await reach(at);
    await giveSign(world, caller, sign);
  }
  await reach(yes.wordsAt);
  return sendWords(world, caller, 'Yes.');
}

/** The one word "yes" counts from here on, so long after the moment: 2,520 ms and 600 for the word. */
const YES_COUNTS_MS = 3_120;
/** How long one word takes to say here. */
const SPOKEN_MS = 700;
/** Longer than anybody needs to say one word. It shows nothing of when the word was begun. */
const LONG_MS = 2_600;
/** Nearly as long as the call is silent before it asks for the answer by itself. */
const LONGEST_MS = 4_500;
const speaking = (at: number) => ({ sign: 'speaking', at }) as const;

const COUNTS: readonly Yes[] = [
  {
    title: 'begun just at the end of the window',
    signs: [speaking(WINDOW_AT_LEAST_MS)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'begun a millisecond after the window',
    signs: [speaking(WINDOW_AT_LEAST_MS + 1)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'whose beginning was reported just long enough before the words',
    signs: [speaking(YES_COUNTS_MS - KNOWN_START_LEAD_MS)],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'begun and said long after the question',
    signs: [speaking(LONGEST_MS - SPOKEN_MS)],
    wordsAt: LONGEST_MS,
  },
];

const DOES_NOT_COUNT: readonly Yes[] = [
  {
    title: 'begun just at the end of the window and said at once',
    signs: [speaking(WINDOW_AT_LEAST_MS)],
    wordsAt: WINDOW_AT_LEAST_MS + SPOKEN_MS,
  },
  {
    title: 'begun a millisecond after the window and said at once',
    signs: [speaking(WINDOW_AT_LEAST_MS + 1)],
    wordsAt: WINDOW_AT_LEAST_MS + 1 + SPOKEN_MS,
  },
  {
    title: 'whose beginning was reported just long enough before words that came quickly',
    signs: [speaking(1_000)],
    wordsAt: 1_000 + KNOWN_START_LEAD_MS,
  },
  {
    title: 'begun in time, with its word a millisecond too soon',
    signs: [speaking(1_000)],
    wordsAt: YES_COUNTS_MS - 1,
  },
  { title: 'begun at the moment itself', signs: [speaking(0)], wordsAt: SPOKEN_MS },
  {
    title: 'begun a millisecond before the end of the window',
    signs: [speaking(WINDOW_AT_LEAST_MS - 1)],
    wordsAt: WINDOW_AT_LEAST_MS - 1 + SPOKEN_MS,
  },
  {
    title: 'begun in the window, however late the word',
    signs: [speaking(WINDOW_AT_LEAST_MS - 1)],
    wordsAt: LONG_MS * 2,
  },
  {
    title: 'whose beginning was reported just too close to the words',
    signs: [speaking(1_000)],
    wordsAt: 1_000 + KNOWN_START_LEAD_MS - 1,
  },
  {
    title: 'whose beginning was reported together with the words',
    signs: [speaking(1_000)],
    wordsAt: 1_000,
  },
  { title: 'with no sign, 2,599 ms after the moment', signs: [], wordsAt: LONG_MS - 1 },
  { title: 'with no sign, 2,600 ms after the moment', signs: [], wordsAt: LONG_MS },
  {
    title: 'whose beginning was reported together with the words, 2,600 ms after the moment',
    signs: [speaking(LONG_MS)],
    wordsAt: LONG_MS,
  },
  {
    title: 'with only the report that the caller stopped speaking',
    signs: [{ sign: 'stopped', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'with a report nobody can read',
    signs: [{ sign: 'unreadable', at: 1_000 }],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title: 'with words not finished before the report of the beginning',
    signs: [{ sign: 'partial', at: 500 }, speaking(1_000)],
    wordsAt: 1_000 + SPOKEN_MS,
  },
];

/** Yeses with nothing that tells when they were begun: their time alone decides. */
const BEGINNING_UNKNOWN: readonly {
  readonly title: string;
  readonly signs: (wordsAt: number) => Yes['signs'];
  readonly countsAt: number;
}[] = [
  {
    title: 'whose beginning was reported just too close to the word',
    signs: (wordsAt) => [speaking(wordsAt - KNOWN_START_LEAD_MS + 1)],
    countsAt: YES_COUNTS_MS,
  },
  { title: 'with no sign, at its time', signs: () => [], countsAt: YES_COUNTS_MS },
  { title: 'with no sign, 4.5 seconds after the moment', signs: () => [], countsAt: LONGEST_MS },
  {
    title: 'whose beginning was reported together with the words, 4.5 seconds after the moment',
    signs: (wordsAt) => [speaking(wordsAt)],
    countsAt: LONGEST_MS,
  },
];

describe('[T06] when a spoken yes was begun, over the socket', () => {
  it.each(COUNTS.map((yes) => [yes.title, yes] as const))(
    '[T06] a yes %s sends one card',
    async (_title, yes) => {
      const asked = await atTheMoment();
      expect(await sayYes(asked, yes)).toEqual([SENDING, ON_SCREEN]);
      expect(asked.party.cashier.framesOf('Card')).toHaveLength(1);
    },
  );

  it.each(DOES_NOT_COUNT.map((yes) => [yes.title, yes] as const))(
    '[T06] a yes %s sends none, and the question comes again',
    async (_title, yes) => {
      const asked = await atTheMoment();
      expect(await sayYes(asked, yes)).toEqual([YES_TOO_EARLY.draft, QUESTIONS.draft]);
      expect(asked.party.cashier.framesOf('Card')).toEqual([]);
      await asked.world.pass(1_000);
      expect(asked.party.cashier.framesOf('Card')).toEqual([]);
    },
  );

  it.each(BEGINNING_UNKNOWN.map((yes) => [yes.title, yes] as const))(
    '[T06] a yes %s sends one card; 3,119 ms after the moment the same yes sends none, and the question comes again',
    async (title, { signs, countsAt }) => {
      const asked = await atTheMoment();
      const inTime: Yes = { title, signs: signs(countsAt), wordsAt: countsAt };
      expect(await sayYes(asked, inTime)).toEqual([SENDING, ON_SCREEN]);
      expect(asked.party.cashier.framesOf('Card')).toHaveLength(1);

      const early = await atTheMoment();
      const wordsAt = YES_COUNTS_MS - 1;
      expect(await sayYes(early, { title, signs: signs(wordsAt), wordsAt })).toEqual([
        YES_TOO_EARLY.draft,
        QUESTIONS.draft,
      ]);
      await early.world.pass(1_000);
      expect(early.party.cashier.framesOf('Card')).toEqual([]);
    },
  );

  it('[T06] a report of speech, then a 7 that has the question read again, then the word of a yes 5.2 s after the new reading: no card is sent', async () => {
    const asked = await atTheMoment();
    const {
      world,
      party: { caller, cashier },
    } = asked;
    await world.pass(WINDOW_AT_LEAST_MS);
    await giveSign(world, caller, 'speaking');
    expect(asksAgain(await caller.press('7'), 'draft')).toBe(true);
    await caller.hearReadbackOut();
    await world.pass(LONG_MS * 2);
    caller.heard();
    await sendWords(world, caller, 'Yes.');
    expect(cashier.framesOf('Card')).toEqual([]);
  });
});

describe('[T06] what the log says of a spoken answer', () => {
  it('[T06] one line of fixed words for each answer, with no transcript, no digit and no time of speech', async () => {
    const asked = await atTheMoment();
    const { world, party } = asked;
    const { caller, cashier } = party;
    const answers = () =>
      world.capture
        .records()
        .filter(
          (record) => record.call === caller.handle && 'answer' in record && 'result' in record,
        );
    expect(answers()).toEqual([]);
    await sayYes(asked, { title: '', signs: [speaking(0)], wordsAt: SPOKEN_MS });
    await caller.hearEverythingOut();
    await world.pass(world.config.timing.consentGuardMs + waitToSpeakMs('Yes, please.'));
    await caller.relay.speak('Yes, please.', { pass: (ms) => world.pass(ms) });
    await world.settle();
    expect(caller.heard()).toEqual([SENDING, ON_SCREEN]);
    expect(cashier.framesOf('Card')).toHaveLength(1);

    const lines = answers();
    expect(lines.map(({ answer, result }) => [answer, result])).toEqual([
      ['yes', 'began-early'],
      ['yes', 'consented'],
    ]);
    for (const line of lines) {
      // The logger's own fields and the handle of the call; everything else is fixed words.
      const own = ['level', 'time', 'pid', 'hostname', 'call'];
      const rest = Object.entries(line).filter(([key]) => !own.includes(key));
      expect(JSON.stringify(rest), 'fixed words only').not.toMatch(/\d|please/iu);
    }
    expect(world.capture.lines.join('\n')).not.toMatch(/yes, please/iu);
  });
});

describe('[T06] the probe call', () => {
  it('[T06] reads no spoken answer: a yes after its readback gives no consent', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    call.say('what is the total');
    await flush(call, testApp.scheduler);
    expect(call.utterances().at(-1)).toBe(probeConsentReadback());
    for (const words of ['Yes.', 'Yes, please.', 'Yes.']) {
      await flush(call, testApp.scheduler, 9_000);
      call.say(words);
      await flush(call, testApp.scheduler);
    }
    expect(linesWith(testApp.capture, 'consent was given')).toBe(0);
    expect(testApp.capture.records().filter((record) => 'answer' in record)).toEqual([]);
  });

  it.each(['speaking', 'turnStart'] as const)(
    '[T06] nor one whose beginning is reported in time by %s and whose word comes late enough: no consent, no end of the test, and a fresh 1 gives the one consent',
    async (report) => {
      const testApp = await voiceTestApp({
        env: { ...localVoiceEnv(), PLAYBACK_TRACKER: 'event' },
      });
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect();
      const pass = (ms: number): Promise<void> => flush(call, testApp.scheduler, ms);
      const consents = (): number => linesWith(testApp.capture, 'consent was given');
      await pass(0);
      await call.playOut({ pass });
      call.say('what is the total');
      await pass(0);
      expect(call.utterances().at(-1)).toBe(probeConsentReadback());
      await call.playOut({ pass });
      await pass(testApp.config.timing.consentGuardMs + 3_000);
      if (report === 'speaking') call.sendInfo({ name: 'clientSpeaking', value: 'on' });
      else call.sendFrame(turnPrompt('ye', { last: false, turnState: 'start' }));
      await pass(1_000);
      call.say('Yes.');
      await pass(0);
      expect(consents()).toBe(0);
      expect(linesWith(testApp.capture, 'a confirmation ended without consent')).toBe(0);
      expect(call.endReceived()).toBe(false);
      const answers = testApp.capture
        .records()
        .filter((record) => 'answer' in record && 'result' in record);
      expect(answers, 'no spoken answer is read').toEqual([]);
      if (call.unheard().length > 0) await call.playOut({ pass });
      await pass(testApp.config.timing.consentGuardMs);
      call.press('1');
      await pass(0);
      expect(consents(), 'a key is what this test waits for').toBe(1);
    },
  );

  it.each([
    ['a millisecond before the guard window ends', -1, false],
    ['in the middle of the guard window', -150, false],
    ['as the message ends', -300, false],
    ['as the guard window ends', 0, true],
  ] as const)(
    '[T06] unfinished words %s, and a 1 after the window: a 1 counts only when the window was over at the words; otherwise the message is read again, and a fresh 1 after that gives the one consent',
    async (_when, fromTheMoment, counts) => {
      const testApp = await voiceTestApp({
        env: { ...localVoiceEnv(), PLAYBACK_TRACKER: 'event' },
      });
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect();
      const pass = (ms: number): Promise<void> => flush(call, testApp.scheduler, ms);
      const consents = (): number => linesWith(testApp.capture, 'consent was given');
      const readings = (): number => call.heard(probeConsentReadback());
      const guardMs = testApp.config.timing.consentGuardMs;
      expect(guardMs).toBe(300);
      await pass(0);
      await call.playOut({ pass });
      call.say('what is the total');
      await pass(0);
      await call.playOut({ pass });
      expect(readings()).toBe(1);

      await pass(guardMs + fromTheMoment);
      call.sendFrame(turnPrompt('ye', { last: false, turnState: 'interim' }));
      await pass(100 - fromTheMoment);
      call.press('1');
      await pass(0);
      expect(consents(), 'the 1 after the window').toBe(counts ? 1 : 0);
      if (counts) {
        expect(readings()).toBe(1);
        return;
      }

      await pass(testApp.config.timing.coalesceMs);
      expect(call.utterances().at(-1)).toBe(probeConsentResult('interrupted'));
      // That line is heard to its end before the message is read again, 5 s after the words.
      await call.playOut({ pass });
      expect(readings(), 'not yet').toBe(1);
      await pass(1_500);
      expect(readings(), 'read again').toBe(2);
      await call.playOut({ pass });
      await pass(guardMs - 1);
      call.press('1');
      await pass(0);
      expect(consents(), 'a 1 too soon after the new reading').toBe(0);
      await pass(1);
      call.press('1');
      await pass(0);
      expect(consents(), 'a fresh 1').toBe(1);
    },
  );
});
