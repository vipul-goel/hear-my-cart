import { PLAYBACK_TRACKERS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  ONE_COFFEE,
  ON_SCREEN,
  PLAYBACK_UNCERTAIN,
  SENDING,
  SPEECH_PAUSED,
  menuActions,
  menuOpened,
  openTwoLanes,
  type Party,
  type World,
} from './helpers/index.js';
import { ASKS, KEYS_ALONE, QUESTIONS, withKeys } from './t06-spoken-support.js';

/*
 * The question of a request prepared by key while speech is paused (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, sections 6.5, 6.6 and 6.8). Nothing the caller says is heard then, so the
 * question names the two keys that answer it and does not ask for a spoken answer, with each playback
 * tracker the server can be set to. The mock caller plays the platform's events, with the values that
 * live calls have shown. Nothing here is evidence for a phone call.
 */

const DRAFT = `${ASKS.draft}${KEYS_ALONE}`;

describe.each(PLAYBACK_TRACKERS)(
  '[T06] a request prepared by key in pause, with the %s playback tracker',
  (tracker) => {
    interface Paused {
      readonly world: World;
      readonly party: Party;
      readonly hear: () => Promise<void>;
    }

    /** Speech is paused, and the request of one coffee is read back. It is playing. */
    async function askedInPause(): Promise<Paused> {
      const env = { PLAYBACK_TRACKER: tracker };
      const { world, a } = await openTwoLanes({ app: 'failClosed', env });
      const { caller } = a;
      const hear = (): Promise<void> => caller.relay.playOut({ pass: (ms) => world.pass(ms) });
      await hear();
      const steps = [
        ['*', SPEECH_PAUSED],
        ['#', menuOpened('Instant coffee, two packets')],
        ['1', menuActions('instant coffee')],
        ['1', 'Enter the new quantity for instant coffee, then press the hash key.'],
      ] as const;
      for (const [key, line] of steps) {
        expect(await caller.press(key)).toEqual([line]);
        await hear();
      }
      expect(await caller.press('1#'), 'the question and its two keys').toEqual([DRAFT]);
      return { world, party: a, hear };
    }

    it(`[T06] with the ${tracker} tracker, the question ends with the two keys, and a 1 after it ${tracker === 'event' ? 'sends the one card' : 'gets the question with them again, and sends nothing'}`, async () => {
      const { world, party, hear } = await askedInPause();
      const { caller, cashier } = party;
      await hear();
      await world.pass(world.config.timing.consentGuardMs);
      expect(caller.heard()).toEqual([]);
      const said = await caller.press('1');
      if (tracker === 'event') {
        expect(said).toEqual([SENDING, ON_SCREEN]);
        expect(cashier.framesOf('Card')).toHaveLength(1);
      } else {
        expect(said).toEqual([PLAYBACK_UNCERTAIN, DRAFT]);
        expect(cashier.framesOf('Card')).toEqual([]);
      }
    });

    it(`[T06] with the ${tracker} tracker, 7 reads it with the two keys again, and words in pause do nothing to it`, async () => {
      const { world, party, hear } = await askedInPause();
      const { caller, cashier } = party;
      await hear();
      await world.pass(world.config.timing.consentGuardMs);
      // The default tracker never knows that a reading has ended, and the call says so at every key.
      expect(await caller.press('7')).toEqual(
        tracker === 'event' ? [DRAFT] : [PLAYBACK_UNCERTAIN, DRAFT],
      );
      await hear();
      await world.pass(world.config.timing.consentGuardMs);
      expect(await caller.say('Yes.'), 'nobody listens').toEqual([]);
      expect(cashier.framesOf('Card')).toEqual([]);
    });

    it(`[T06] with the ${tracker} tracker, nobody is asked to say yes or no in a silence, and the question is not read again by itself`, async () => {
      const { world, party, hear } = await askedInPause();
      const { caller, cashier } = party;
      await hear();
      // Far longer than the 5 seconds after which a caller with speech on is asked, and less than the
      // request lives.
      await world.pass(30_000);
      expect(caller.heard()).toEqual([]);
      expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
      expect(cashier.framesOf('Card')).toEqual([]);
    });
  },
);

it('[T06] with speech on, the same request by key ends with how to answer it by voice, where the keys stand in pause', () => {
  expect(ONE_COFFEE.readback).toBe(QUESTIONS.draft);
  expect(withKeys(ONE_COFFEE.readback, KEYS_ALONE)).toBe(DRAFT);
});
