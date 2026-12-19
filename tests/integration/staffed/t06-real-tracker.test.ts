import { PLAYBACK_TRACKERS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  ONE_COFFEE,
  ON_SCREEN,
  PLAYBACK_UNCERTAIN,
  SENDING,
  expectUntouched,
  markLane,
  menuActions,
  menuOpened,
  openTwoLanes,
  type Caller,
  type World,
} from './helpers/index.js';

/*
 * The consent gate on the app the server runs, with each playback tracker it can be set to
 * (docs/TEST_PLAN.md, section 3 and T06; docs/FEATURES.md, section 6.5). Neither ever learns that a
 * readback has finished: one never says so, and the other has been taught no event of the platform
 * yet. Until the events of a live call are confirmed, no request can be sent on either.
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

/** The guided request of one coffee instead of two, up to its readback, which is still playing. */
async function askByKeypad(caller: Caller): Promise<void> {
  const steps = [
    ['#', menuOpened('Instant coffee, two packets')],
    ['1', menuActions('instant coffee')],
    ['1', NEW_QUANTITY],
  ] as const;
  for (const [key, line] of steps) {
    expect(await caller.press(key)).toEqual([line]);
    await caller.hearOut();
  }
  expect(await caller.press('1#')).toEqual([ONE_COFFEE.readback]);
}

/** Keys to press, milliseconds to wait, or `PLAYED`. */
type Step = string | number | typeof PLAYED;
/**
 * The platform reports in two made-up messages that the readback was played. The fail-closed
 * tracker believes no report, and the event tracker none it has not been taught, so they change
 * nothing: that is the point of sending them.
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
