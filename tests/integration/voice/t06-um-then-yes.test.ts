import { probeConsentReadback } from '@hear-my-cart/server/voice/templates';
import { turnPrompt, type RelayCall } from '../../support/mock-relay-caller/index.js';
import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../support/harness.js';
import {
  ON_SCREEN,
  SENDING,
  openTwoLanes,
  plainAnswer,
  type ModelAnswer,
} from '../staffed/helpers/index.js';
import { QUESTIONS, askForOne } from '../staffed/t06-spoken-support.js';
import { giveSign, sendWords } from './start-of-speech-support.js';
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
import {
  GUARD_MS,
  HANDED_OVER_MS,
  REPORTS,
  WINDOW_AT_LEAST_MS,
  YES_COUNTS_MS,
  answersOf,
  expectNothingDone,
  playOut,
  questionAsked,
  type Report,
  type WaitingCall,
} from './waiting-question-support.js';

/*
 * "Um" and then "yes", both begun before the question was over and its guard window had passed
 * (docs/TEST_PLAN.md, T06; docs/FEATURES.md, section 6.5). The words of "um" come first, and whatever
 * showed that the caller spoke goes with them. So a report that comes after them can be about a yes
 * that began long before, and it shows a beginning only when no other words came in the 2,500 ms
 * before it. In each order played here the yes sends nothing, withdraws nothing and ends nothing:
 * whenever "um" comes, whatever the call makes of it, and whichever of the two reports of a beginning
 * the platform gives, before the words of "um", after them or both. That is so also when the word of
 * the yes comes so late that it would count without the "um", as long as its report comes less than
 * 2,500 ms after the words of "um". Every message comes over the signed relay socket.
 */

/** How long one word takes to say here. */
const SPOKEN_MS = 700;
/** So long after its last report the word of a yes comes after 3,100 ms in every case here. */
const LATE_WORD_MS = 3_200;
const UM = 'Um.';
const YES = 'Yes.';

/** When the platform reports the beginning of the yes: about the words of "um". */
const REPORTED = ['before', 'after', 'before and after'] as const;

/** When the words of "um" come. */
const UM_COMES = [
  'before the question is over',
  'as the question ends',
  'in the guard window',
  'as the guard window ends',
  'after it',
] as const;

const CASES = REPORTS.flatMap((report) =>
  REPORTED.flatMap((reported) =>
    UM_COMES.flatMap((umComes) =>
      [SPOKEN_MS, LATE_WORD_MS].map((wordAfterMs) => ({ report, reported, umComes, wordAfterMs })),
    ),
  ),
);

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
});

/* ------------------------------------------------------------------------------------------ *
 * The full conversation
 * ------------------------------------------------------------------------------------------ */

/** What the call makes of "um". */
const MEANINGS: readonly (readonly [title: string, answer: ModelAnswer])[] = [
  ['words the model cannot use', plainAnswer({ kind: 'unsupported' })],
  ['a question the call answers', plainAnswer({ kind: 'query', field: 'total' })],
  ['words the model takes 2 seconds for', plainAnswer({ kind: 'unsupported' }, { delayMs: 2_000 })],
];

interface Told {
  readonly um: string[];
  readonly yes: string[];
}

/** "Um" and "yes" as a case says. Gives what the caller hears for each. */
async function umThenYes(
  call: WaitingCall,
  { report, reported, umComes, wordAfterMs }: (typeof CASES)[number],
): Promise<Told> {
  const { world, party } = call;
  const { caller } = party;
  const um: string[] = [];
  const sayUm = async (): Promise<void> => {
    if (reported !== 'after') await giveSign(world, caller, report);
    um.push(...(await sendWords(world, caller, UM)));
  };
  // The sound of "um" itself, over the question.
  await giveSign(world, caller, report);
  if (umComes === 'before the question is over') await sayUm();
  if (umComes !== 'before the question is over') {
    um.push(...(await playOut(call)));
    const waited = {
      'as the question ends': 0,
      'in the guard window': GUARD_MS - 100,
      'as the guard window ends': GUARD_MS,
      'after it': GUARD_MS + WINDOW_AT_LEAST_MS + 100,
    }[umComes];
    await world.pass(waited);
    um.push(...caller.heard());
    await sayUm();
  }
  if (reported !== 'before') {
    // The report belongs to the yes that was begun long ago; it comes late, and in time by itself.
    await world.pass(WINDOW_AT_LEAST_MS);
    um.push(...caller.heard());
    if (report === 'speaking') caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
    else caller.relay.sendFrame(turnPrompt('ye', { last: false, turnState: 'start' }));
  }
  await world.pass(wordAfterMs);
  um.push(...caller.heard());
  const yes = await sendWords(world, caller, YES);
  return { um, yes };
}

/** All that is said is heard out, and time passes: nothing comes of the yes later either. */
async function expectNothingLater(call: WaitingCall): Promise<void> {
  for (let round = 0; round < 6; round += 1) {
    await playOut(call);
    await call.world.pass(1_000);
    call.party.caller.heard();
    expectNothingDone(call, `later, round ${String(round)}`);
  }
}

describe.each(['draft', 'withdrawal'] as const)(
  '[T06] "um" and a yes that both began too early, to a waiting %s in the full conversation',
  (kind) => {
    describe.each(MEANINGS)('[T06] "um" as %s', (_title, answer) => {
      it.each(CASES)(
        '[T06] "um" comes $umComes, the yes is reported $reported it by $report, and its word comes $wordAfterMs ms later: nothing comes of the yes, then or later',
        async (one) => {
          const call = await questionAsked('scripted', kind);
          call.world.model.whenAsked(UM, answer);
          call.world.model.whenAsked(YES, plainAnswer({ kind: 'unsupported' }));
          const told = await umThenYes(call, one);
          expectNothingDone(call, `the yes: ${told.yes.join(' ')}`);
          expect(told.yes.join(' ')).not.toContain(SENDING);
          expect(answersOf(call)).not.toContain('yes: consented');
          await expectNothingLater(call);
        },
      );
    });

    it.each(CASES)(
      '[T06] with the event tracker, "um" comes $umComes, the yes is reported $reported it by $report, and its word comes $wordAfterMs ms later: nothing comes of the yes, then or later',
      async (one) => {
        const call = await questionAsked('event', kind);
        const told = await umThenYes(call, one);
        expectNothingDone(call, `the yes: ${told.yes.join(' ')}`);
        expect(answersOf(call)).not.toContain('yes: consented');
        await expectNothingLater(call);
      },
    );
  },
);

describe('[T06] how long after other words a report shows the beginning of a yes', () => {
  /**
   * The request is read back in no time, so that the words that asked for it are the other words: they
   * came so long before the report. The word of the yes comes late enough to count.
   */
  async function yesReported(report: Report, afterWordsMs: number): Promise<WaitingCall & Told> {
    const { world, a } = await openTwoLanes();
    await askForOne(world, a.caller);
    const saidAt = world.scheduler.now();
    const tracker = world.trackers()?.[0];
    const question = tracker?.sent().at(-1);
    if (tracker === undefined || question === undefined) throw new Error('expected a question');
    expect(question.text).toContain(QUESTIONS.draft);
    tracker.finish(question.id);
    await world.settle();
    await world.pass(afterWordsMs);
    expect(world.scheduler.now() - saidAt, 'the time since the words').toBe(afterWordsMs);
    await giveSign(world, a.caller, report);
    await world.pass(GUARD_MS + YES_COUNTS_MS - afterWordsMs);
    const yes = await sendWords(world, a.caller, YES);
    return { tracker: 'scripted', kind: 'draft', world, party: a, um: [], yes };
  }

  it.each(REPORTS)(
    '[T06] a yes reported by %s 2,499 ms after the caller’s words before it sends nothing, and the question comes again; 2,500 ms after them it sends one card',
    async (report) => {
      const soon = await yesReported(report, HANDED_OVER_MS - 1);
      expect(soon.yes).toEqual(['Nothing was sent yet. Let me ask again.', QUESTIONS.draft]);
      expect(answersOf(soon)).toEqual(['yes: start-unknown']);
      expectNothingDone(soon, 'a yes reported too soon after other words');

      const later = await yesReported(report, HANDED_OVER_MS);
      expect(later.yes).toEqual([SENDING, ON_SCREEN]);
      expect(later.party.cashier.framesOf('Card')).toHaveLength(1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The keypad test
 * ------------------------------------------------------------------------------------------ */

describe('[T06] "um" and a yes that both began too early, on a call with the keypad test and the event tracker', () => {
  const READBACK = probeConsentReadback();

  function sendReport(call: RelayCall, report: Report): void {
    if (report === 'speaking') call.sendInfo({ name: 'clientSpeaking', value: 'on' });
    else call.sendFrame(turnPrompt('ye', { last: false, turnState: 'start' }));
  }

  it.each(CASES)(
    '[T06] "um" comes $umComes, the yes is reported $reported it by $report, and its word comes $wordAfterMs ms later: no consent and no end of the test, and a fresh 1 still gives the one consent',
    async ({ report, reported, umComes, wordAfterMs }) => {
      const testApp = await voiceTestApp({
        env: { ...localVoiceEnv(), PLAYBACK_TRACKER: 'event' },
      });
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect();
      const pass = (ms: number): Promise<void> => flush(call, testApp.scheduler, ms);
      const nothing = (when: string): void => {
        expect(linesWith(testApp.capture, 'consent was given'), when).toBe(0);
        expect(linesWith(testApp.capture, 'a confirmation ended without consent'), when).toBe(0);
        expect(call.endReceived(), when).toBe(false);
      };
      await pass(0);
      await call.playOut({ pass });
      call.say('what is the total');
      await pass(0);
      expect(call.utterances().at(-1)).toBe(READBACK);

      const sayUm = async (): Promise<void> => {
        if (reported !== 'after') sendReport(call, report);
        call.say(UM);
        await pass(0);
      };
      sendReport(call, report);
      if (umComes === 'before the question is over') {
        await sayUm();
      } else {
        await call.playOut({ pass });
        await pass(
          {
            'as the question ends': 0,
            'in the guard window': GUARD_MS - 100,
            'as the guard window ends': GUARD_MS,
            'after it': GUARD_MS + WINDOW_AT_LEAST_MS + 100,
          }[umComes],
        );
        await sayUm();
      }
      if (reported !== 'before') {
        await pass(WINDOW_AT_LEAST_MS);
        sendReport(call, report);
      }
      await pass(wordAfterMs);
      call.say(YES);
      await pass(0);
      nothing('the yes');
      if (call.unheard().length > 0) await call.playOut({ pass });
      await pass(6_000);
      nothing('later');

      // The test still waits for its key: once the question was heard to its end again, a 1 counts.
      // After three interrupted readings the call asks for a 7 first.
      const askedFor7 = call.utterances().at(-1)?.includes('Press 7') === true;
      call.press(askedFor7 ? '7' : '1');
      await pass(0);
      for (let round = 0; round < 3 && !call.endReceived(); round += 1) {
        if (call.unheard().length > 0) await call.playOut({ pass });
        await pass(GUARD_MS);
        if (linesWith(testApp.capture, 'consent was given') === 0) call.press('1');
        await pass(0);
      }
      expect(linesWith(testApp.capture, 'consent was given')).toBe(1);
    },
  );
});
