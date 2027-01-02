import { PLAYBACK_TRACKERS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { waitToSpeakMs } from '../../support/mock-relay-caller/index.js';
import { sentencesInLog } from '../typed-caller/helpers/log.js';
import {
  ONE_COFFEE,
  ON_SCREEN,
  PLAYBACK_UNCERTAIN,
  SENDING,
  TOO_EARLY,
  expectUntouched,
  markLane,
  menuActions,
  menuOpened,
  openTwoLanes,
  type Caller,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';
import { KEYS_ALONE, KEYS_OF_ANSWER, YES_TOO_EARLY, withKeys } from './t06-spoken-support.js';

/*
 * The consent gate on the app the server runs, with each playback tracker it can be set to
 * (docs/TEST_PLAN.md, section 3 and T06; docs/FEATURES.md, section 6.5). The fail-closed tracker,
 * which is the default, never says that a readback has finished, so no request can be sent on it.
 * The event tracker says so only when the platform has reported the whole readback as played, in the
 * order live calls have shown. The mock caller plays those events here as live calls have
 * shown them: the speaking events say `on` and `off`, and `tokensPlayed` comes as a sentence ends, with
 * the text just played. That one comes after a question mark that another sentence follows, as in a
 * readback, shows only in the times of six answers on live calls, and in no log line.
 */

/** The question for the new quantity in the keypad menu. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';

/** No register was ever sent a card, and no lane has a request. */
function expectNoCardAnywhere(world: World, after: string): void {
  for (const cashier of world.cashiers()) {
    const frames = [...cashier.framesOf('Card'), ...cashier.framesOf('CardUpdate')];
    expect(frames, `${after}: cards sent to ${cashier.lane}`).toEqual([]);
    const open = world.services.requests.openCards(cashier.lane);
    expect(open, `${after}: requests of ${cashier.lane}`).toEqual([]);
  }
}

/**
 * The guided request of one coffee instead of two, up to its readback, which is still playing. Each
 * line before it is heard out, by default with the time it takes and no event.
 */
async function askByKeypad(
  caller: Caller,
  hear: () => Promise<void> = () => caller.hearOut(),
): Promise<void> {
  const steps = [
    ['#', menuOpened('Instant coffee, two packets')],
    ['1', menuActions('instant coffee')],
    ['1', NEW_QUANTITY],
  ] as const;
  for (const [key, line] of steps) {
    expect(await caller.press(key)).toEqual([line]);
    await hear();
  }
  expect(await caller.press('1#')).toEqual([ONE_COFFEE.readback]);
}

/** Keys to press, milliseconds to wait, or `PLAYED`. */
type Step = string | number | typeof PLAYED;
/**
 * The platform reports in two messages that the readback was played, but not as on a live call: the
 * speech stops without having begun, and is reported as played after that. The fail-closed tracker
 * believes no report, and the event tracker none in another order than the one it knows, so they
 * change nothing: that is the point of sending them.
 */
const PLAYED = Symbol('played');

/** The whole request by the keypad once more, and the time its readback takes. */
const AGAIN: readonly Step[] = ['#', 9_000, '1', 15_000, '1', 9_000, '1#', 20_000];
/** Ones pressed every second for longer than a draft lives. */
const EVERY_SECOND: readonly Step[] = Array.from({ length: 50 }, () => [1_000, '1']).flat();

interface Sequence {
  readonly what: string;
  readonly steps: readonly Step[];
  /**
   * How often the request is read back in the whole call: the first time, when it is made again,
   * and after each 1 or 7 while a draft lives, which is 45 seconds. A burst of keys read with the
   * clock standing still is one answer; keys with speech between them are one answer each, as in
   * 'a 1 again and again'.
   *
   * The call also reads it again by itself, at most twice in a row, when nobody has said or pressed
   * anything for about 5 seconds after a reading must be over. By the server's estimate the
   * readback takes 12.3 seconds, and the line that comes before a further reading 9.1. So in silence
   * the first reading of its own comes about 17.3 seconds after the request was read back, and the
   * second about 26.4 seconds after the first. In pause there is none.
   */
  readonly readbacks: number;
}

const SEQUENCES: readonly Sequence[] = [
  // The two ones at once bring two readings, which are not over long enough after 20 seconds.
  { what: 'a 1 again and again', readbacks: 6, steps: ['1', '1', 20_000, '1', '1', '1'] },
  // The first, and one for each second from 1 to 44: never a silence.
  { what: 'a 1 every second', readbacks: 45, steps: EVERY_SECOND },
  // The first, one for the first burst, one by itself in the 30 seconds and one for the second
  // burst. The last burst comes when the draft is over.
  {
    what: 'a burst of ones early and late',
    readbacks: 4,
    steps: ['1111', 30_000, '1111', 20_000, '1111'],
  },
  // The first, and one for each key. A 7 brings the line and the readback, 21.4 seconds together, so
  // a reading of the call's own comes no sooner than about 26.4 seconds after it. Each 1 comes 17
  // seconds after the 7 before it.
  { what: 'a 7 and then a 1, twice', readbacks: 5, steps: ['7', 17_000, '1', '7', 17_000, '1'] },
  // The first, two by itself, after about 17.3 and 43.6 seconds, and one for the 1 that comes a
  // millisecond before the draft is over.
  {
    what: 'a 1 around the expiry of the draft',
    readbacks: 4,
    steps: [44_999, '1', 1, '1', 1_000, '1'],
  },
  {
    what: 'the request made again in pause',
    readbacks: 4,
    steps: ['*', '1', 20_000, ...AGAIN, '1', '*', '1'],
  },
  // The first, the new request, one by itself in the 20 seconds after it, and one for each 1.
  {
    what: 'the request made again after a cancel',
    readbacks: 5,
    steps: ['2', '1', 9_000, ...AGAIN, '1', '1'],
  },
  // The first and one by itself. The 2 in the burst cancels the request, and the ones after it
  // choose in the keypad menu.
  {
    what: 'every key and then a 1',
    readbacks: 2,
    steps: [20_000, '1234567890*#', 20_000, '1', 20_000, '1'],
  },
  // The first, one by itself before the second report, and one for each 1.
  {
    what: 'a 1 after a report of playback',
    readbacks: 4,
    steps: [PLAYED, 20_000, PLAYED, 1_000, '1', '1'],
  },
];

/** The two forms of the readback: with speech on, and in pause, where only a key can answer it. */
const READBACKS: readonly string[] = [
  ONE_COFFEE.readback,
  withKeys(ONE_COFFEE.readback, KEYS_ALONE),
];

describe.each(PLAYBACK_TRACKERS)(
  '[T06] the real server with its %s playback tracker',
  (tracker) => {
    const options = { app: 'failClosed', env: { PLAYBACK_TRACKER: tracker } } as const;

    it(`[T06] with the ${tracker} tracker, a request made correctly by the keypad is read back, and a 1 after it puts no card on any lane: the caller is told so and hears it again (EC-CONS-17, -18)`, async () => {
      const { world, a, b } = await openTwoLanes(options);
      expect(world.config.playbackTracker).toBe(tracker);
      const bystander = markLane(world, b);
      const { caller, cashier } = a;
      await askByKeypad(caller);
      for (const time of ['first', 'second']) {
        await caller.hearReadbackOut();
        expect(caller.heard()).toEqual([]);
        expect(await caller.press('1'), `the ${time} 1`).toEqual([
          PLAYBACK_UNCERTAIN,
          ONE_COFFEE.readback,
        ]);
        expectNoCardAnywhere(world, `the ${time} 1`);
      }
      expect(cashier.writes(), 'the sample bill and nothing after it').toHaveLength(1);
      expectUntouched(bystander, a);
    });

    it.each(SEQUENCES)(
      `[T06] with the ${tracker} tracker, no card reaches any lane: $what (EC-CONS-17, -18)`,
      async ({ steps, readbacks }) => {
        const { world, a, b } = await openTwoLanes(options);
        expect(world.config.playbackTracker).toBe(tracker);
        const bystander = markLane(world, b);
        const { caller } = a;
        await askByKeypad(caller);
        for (const step of steps) {
          if (step === PLAYED) {
            caller.relay.sendInfo({ name: 'agentSpeaking', value: 'off' });
            caller.relay.sendInfo({ name: 'tokensPlayed', value: ONE_COFFEE.readback });
            await world.settle();
          } else if (typeof step === 'number') {
            await world.pass(step);
          } else {
            caller.relay.press(step);
            // Wait until the server has read every key of the burst, with its clock standing still.
            // Settling runs the timers due now, also while keys still arrive, and a line said between
            // two keys would make the keys after it a second answer.
            await caller.relay.sync();
            await world.settle();
          }
          expectNoCardAnywhere(world, `after ${String(step)}`);
        }
        // What else is said depends on the keys. Only these two lines would claim a request.
        const lines = caller.heard();
        expect(lines).not.toContain(SENDING);
        expect(lines).not.toContain(ON_SCREEN);
        const readBack = caller.lines().filter((line) => READBACKS.includes(line));
        expect(readBack.length, 'how often the request was read back').toBe(readbacks);
        // Only the event tracker logs the form of a report it was shown, once for each form.
        const reported = world.capture.records().filter((r) => r.event === 'playbackEventShape');
        const expected = tracker === 'event' && steps.includes(PLAYED) ? 1 : 0;
        expect(reported.length, 'forms of reports the tracker saw').toBe(expected);
        expectUntouched(bystander, a);
      },
    );
  },
);

/** A call whose readback is about to be played, with the platform's events as on a live call. */
interface Asked {
  readonly world: World;
  readonly party: Party;
  readonly bystander: LaneMark;
  /** Lets time pass between the platform's messages. */
  readonly pass: (ms: number) => Promise<void>;
}

/** How long a readback that was cut off waits at the most before it is read again. As built. */
const READ_AGAIN_MS = 5_000;
/** The line for words that ask for nothing the call can do. As built. */
const CANNOT_HELP = "I can't help with that.";
/** A clear yes, with a second word that is no fixed answer of a log line either. */
const SPOKEN_YES = 'Yes, please.';

/** The log holds none of these words, but for the fixed name of what the call made of an answer. */
function expectNotInLog(world: World, ...words: readonly string[]): void {
  expect(sentencesInLog(world.capture, words), 'words of the caller in the log').toEqual([]);
}

describe.each(PLAYBACK_TRACKERS)(
  '[T06] speech reported as on live calls, to the real server with its %s playback tracker',
  (tracker) => {
    const consents = tracker === 'event';

    async function askedByKeypad(): Promise<Asked> {
      const env = { PLAYBACK_TRACKER: tracker };
      const { world, a, b } = await openTwoLanes({ app: 'failClosed', env });
      expect(world.config.playbackTracker).toBe(tracker);
      const bystander = markLane(world, b);
      const pass = (ms: number): Promise<void> => world.pass(ms);
      const { caller } = a;
      // The lines that linked the call were heard without a report. They are reported now.
      await caller.relay.playOut({ pass });
      await askByKeypad(caller, () => caller.relay.playOut({ pass }));
      return { world, party: a, bystander, pass };
    }

    /** The caller hears the readback to its end, lets the guard window pass and presses 1. */
    async function pressAfterTheEnd({ world, party, pass }: Asked): Promise<string[]> {
      const { caller } = party;
      await caller.relay.playOut({ pass });
      await pass(world.config.timing.consentGuardMs);
      expect(caller.heard(), 'nothing is said while the readback waits for its key').toEqual([]);
      return caller.press('1');
    }

    /** What a 1 pressed after the readback was heard to its end does with this tracker. */
    function expectTheOneToCount({ world, party }: Asked, lines: readonly string[]): void {
      if (!consents) {
        expect(lines).toEqual([PLAYBACK_UNCERTAIN, ONE_COFFEE.readback]);
        expectNoCardAnywhere(world, 'a 1 the tracker cannot vouch for');
        return;
      }
      expect(lines).toEqual([SENDING, ON_SCREEN]);
      const card = party.cashier.card();
      expect(card).toMatchObject({ existingQuantity: 2, requestedQuantity: 1 });
      const sent = party.cashier.framesOf('Card').map((frame) => frame.card.requestId);
      expect(sent, 'one card, once').toEqual([card.requestId]);
    }

    it(`[T06] with the ${tracker} tracker, a 1 after a readback that was reported as played to its end ${consents ? 'sends the one card' : 'sends nothing'} (EC-CONS-17, -18)`, async () => {
      const asked = await askedByKeypad();
      expectTheOneToCount(asked, await pressAfterTheEnd(asked));
      expectUntouched(asked.bystander, asked.party);
    });

    it(`[T06] with the ${tracker} tracker, a 1 just as the readback ends, and one at the end of the guard window after it, send nothing (EC-CONS-02, -05)`, async () => {
      const asked = await askedByKeypad();
      const { world, party, pass } = asked;
      const { caller } = party;
      const { consentGuardMs, alertQuietMs } = world.config.timing;
      await caller.relay.playOut({ pass });
      const lines = await caller.press('1');
      await pass(consentGuardMs - 1);
      lines.push(...(await caller.press('1')));
      expectNoCardAnywhere(world, 'a 1 in the guard window');
      await pass(alertQuietMs);
      lines.push(...caller.heard());
      // The event tracker knows that the readback was heard, so these keys came too early.
      const readAgain = [PLAYBACK_UNCERTAIN, ONE_COFFEE.readback];
      expect(lines).toEqual(consents ? [TOO_EARLY] : [...readAgain, ...readAgain]);
      expectNoCardAnywhere(world, 'the answer to it');
      expectTheOneToCount(asked, await pressAfterTheEnd(asked));
      expectUntouched(asked.bystander, party);
    });

    it.each([
      { answered: 'before-stop', when: 'before the platform reports that the speech stopped' },
      { answered: 'after-stop', when: 'after that report and before the interrupt' },
      { answered: 'after-interrupt', when: 'after the interrupt' },
    ] as const)(
      `[T06] with the ${tracker} tracker, a 1 over the readback sends nothing, and the request is read once more and no oftener, with the key answered $when (EC-CONS-01)`,
      async ({ answered }) => {
        const asked = await askedByKeypad();
        const { world, party, pass } = asked;
        const { caller } = party;
        for (const time of ['first', 'second']) {
          await caller.relay.startPlaying({ pass, sentences: 1 });
          expect(caller.heard()).toEqual([]);
          await caller.relay.cutWithKey('1', { pass, answered });
          expect(caller.heard(), `the ${time} early 1`).toEqual([
            PLAYBACK_UNCERTAIN,
            ONE_COFFEE.readback,
          ]);
          expectNoCardAnywhere(world, `the ${time} early 1`);
        }
        // The readback after the key was not cut off with the one before it: it is not read again.
        await pass(READ_AGAIN_MS + 1_000);
        expect(caller.heard()).toEqual([]);
        expectTheOneToCount(asked, await pressAfterTheEnd(asked));
        // The log tells what became of each readback, and why.
        const judged = world.capture
          .records()
          .filter(({ event, call }) => event === 'playbackJudged' && call === caller.handle)
          .map(({ answer, reason }) => `${String(answer)} ${String(reason)}`);
        expect(judged.slice(-3)).toEqual(
          consents ? ['interrupted cutOff', 'interrupted cutOff', 'finished played'] : [],
        );
        expectUntouched(asked.bystander, party);
      },
    );

    it(`[T06] with the ${tracker} tracker, a yes over the readback sends nothing, then or later: the question is asked again at once, and a 1 after the new reading ${consents ? 'sends the one card' : 'sends nothing either'} (EC-CONS-03, -09)`, async () => {
      const asked = await askedByKeypad();
      const { world, party, pass } = asked;
      const { caller } = party;
      await caller.relay.startPlaying({ pass, sentences: 1 });
      await caller.relay.cutByVoice(SPOKEN_YES, { pass });
      await world.settle();
      // The same line with each tracker: the yes itself began while the readback was still playing,
      // which the call can tell without knowing whether a readback was ever heard to its end.
      expect(caller.heard()).toEqual([YES_TOO_EARLY.draft, ONE_COFFEE.readback]);
      expectNoCardAnywhere(world, 'a yes over the readback');

      const after = await pressAfterTheEnd(asked);
      expectTheOneToCount(asked, after);
      expectNotInLog(world, 'Yes', 'please');
      expectUntouched(asked.bystander, party);
    });

    it(`[T06] with the ${tracker} tracker, a yes begun after a readback that was reported as played to its end ${consents ? 'sends the one card, and a second yes nothing more' : 'sends nothing: the call cannot tell that the question was heard, says so and asks again'} (EC-CONS-17, -18)`, async () => {
      const asked = await askedByKeypad();
      const { world, party, pass } = asked;
      const { caller } = party;
      await caller.relay.playOut({ pass });
      await pass(world.config.timing.consentGuardMs + waitToSpeakMs(SPOKEN_YES));
      expect(caller.heard()).toEqual([]);
      expectNoCardAnywhere(world, 'a readback heard to its end');
      await caller.relay.speak(SPOKEN_YES, { pass });
      await world.settle();
      expectTheOneToCount(asked, caller.heard());

      if (consents) {
        await caller.relay.speak(SPOKEN_YES, { pass });
        await world.settle();
        expect(caller.heard(), 'a second yes').toEqual([]);
        expect(party.cashier.framesOf('Card'), 'still one card').toHaveLength(1);
      }
      expectNotInLog(world, 'Yes', 'please');
      expectUntouched(asked.bystander, party);
    });

    it(`[T06] with the ${tracker} tracker, words with a yes in them after the readback send nothing (EC-CONS-03)`, async () => {
      const asked = await askedByKeypad();
      const { world, party, pass } = asked;
      const { caller } = party;
      // The question names the keys from the second failure in a row on, whatever the call can tell of
      // what was heard.
      for (const [words, question] of [
        ['Yes, approve it.', ONE_COFFEE.readback],
        ['Yes, marmalade.', withKeys(ONE_COFFEE.readback, KEYS_OF_ANSWER)],
      ] as const) {
        await caller.relay.playOut({ pass });
        await pass(world.config.timing.consentGuardMs + waitToSpeakMs(words));
        expect(caller.heard(), 'before the words').toEqual([]);
        await caller.relay.speak(words, { pass });
        await world.settle();
        expect(caller.heard(), words).toEqual([CANNOT_HELP, question]);
        expectNoCardAnywhere(world, words);
      }
      expectNotInLog(world, 'Yes', 'approve', 'marmalade');
      expectUntouched(asked.bystander, party);
    });
  },
);
