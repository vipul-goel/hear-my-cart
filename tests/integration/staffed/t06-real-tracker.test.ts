import { PLAYBACK_TRACKERS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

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

/*
 * The consent gate on the app the server runs, with each playback tracker it can be set to
 * (docs/TEST_PLAN.md, section 3 and T06; docs/FEATURES.md, section 6.5). The fail-closed tracker,
 * which is the default, never says that a readback has finished, so no request can be sent on it.
 * The event tracker says so only when the platform has reported the whole readback as played, in the
 * order live calls have shown. The mock caller plays those events here. Their values are assumed, so
 * a live call still has to confirm them.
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
   */
  readonly readbacks: number;
}

const SEQUENCES: readonly Sequence[] = [
  { what: 'a 1 again and again', readbacks: 6, steps: ['1', '1', 20_000, '1', '1', '1'] },
  // The first, and one for each second from 1 to 44.
  { what: 'a 1 every second', readbacks: 45, steps: EVERY_SECOND },
  {
    what: 'a burst of ones early and late',
    readbacks: 3,
    steps: ['1111', 30_000, '1111', 20_000, '1111'],
  },
  { what: 'a 7 and then a 1, twice', readbacks: 5, steps: ['7', 20_000, '1', '7', 17_000, '1'] },
  {
    what: 'a 1 around the expiry of the draft',
    readbacks: 2,
    steps: [44_999, '1', 1, '1', 1_000, '1'],
  },
  {
    what: 'the request made again in pause',
    readbacks: 4,
    steps: ['*', '1', 20_000, ...AGAIN, '1', '*', '1'],
  },
  {
    what: 'the request made again after a cancel',
    readbacks: 4,
    steps: ['2', '1', 9_000, ...AGAIN, '1', '1'],
  },
  // The 2 in the burst cancels the request, and the ones after it choose in the keypad menu.
  {
    what: 'every key and then a 1',
    readbacks: 1,
    steps: [20_000, '1234567890*#', 20_000, '1', 20_000, '1'],
  },
  {
    what: 'a 1 after a report of playback',
    readbacks: 3,
    steps: [PLAYED, 16_000, PLAYED, 1_000, '1', '1'],
  },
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
        const readBack = caller.lines().filter((line) => line === ONE_COFFEE.readback);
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
/** What the call says to words that ask for nothing it can do. As built. */
const CANNOT_HELP = "I can't help with that.";
/** The same, once the readback was heard and waits for its key. As built. */
const STILL_WAITING =
  'Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.';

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

    it(`[T06] with the ${tracker} tracker, a caller who says yes over the readback, or after it, sends nothing (EC-CONS-03, -09)`, async () => {
      const asked = await askedByKeypad();
      const { world, party, pass } = asked;
      const { caller } = party;
      await caller.relay.startPlaying({ pass, sentences: 1 });
      await caller.relay.cutByVoice('Yes.', { pass });
      await world.settle();
      expect(caller.heard()).toEqual([CANNOT_HELP]);
      expectNoCardAnywhere(world, 'a yes over the readback');
      await pass(READ_AGAIN_MS);
      expect(caller.heard()).toEqual([ONE_COFFEE.readback]);

      // Both lines are heard to their end. Only the event tracker can say so: without it the words may
      // have come over the readback, which is then read again.
      await caller.relay.playOut({ pass });
      await pass(world.config.timing.consentGuardMs);
      await caller.relay.speak('Yes.', { pass });
      await world.settle();
      expect(caller.heard()).toEqual([consents ? `${CANNOT_HELP} ${STILL_WAITING}` : CANNOT_HELP]);
      await caller.relay.playOut({ pass });
      await pass(READ_AGAIN_MS);
      expect(caller.heard()).toEqual(consents ? [] : [ONE_COFFEE.readback]);
      expectNoCardAnywhere(world, 'a yes after the readback');
      expect(world.capture.lines.join('\n')).not.toMatch(/\byes\b/iu);
      expectUntouched(asked.bystander, party);
    });
  },
);
