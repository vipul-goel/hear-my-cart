import { describe, expect, it } from 'vitest';

import { expectChoices, expectNoKey, received, speak } from '../staffed/spoken-support.js';
import {
  NUMBER_A,
  SAMPLE,
  expectClosingWords,
  expectDemoStarted,
  expectQuietEnd,
  openShop,
  reviewTotal,
  untilScanned,
} from './helpers/index.js';
import { unreachableAnswer } from '../staffed/helpers/index.js';

/*
 * A demo from its first word to its end without the language model (docs/TEST_PLAN.md, T12;
 * docs/FEATURES.md, F06 "Solo mode" and F08): the words that start it and those that finish it are
 * fixed, so they work while the model is down, and the model is never asked for them.
 */

const WORDS = ['what was that', 'the demo', "I'm finished"] as const;

describe('[T12] a demo led by speech without the language model', () => {
  it.each(['cannot be reached', 'times out'])(
    '[T12][F06] the model %s: the demo starts by words, its items are scanned, "I\'m finished" says the review total, and the call ends after the quiet; no key was pressed and the model was never asked',
    async (how) => {
      const shop = await openShop();
      const { world } = shop;
      for (const words of WORDS) {
        if (how === 'times out') world.model.timesOutWhenAsked(words);
        else world.model.whenAsked(words, unreachableAnswer());
      }
      const caller = await world.dial(NUMBER_A);
      await caller.hearEverythingOut();
      const again = await speak(world, caller, 'what was that');
      expectChoices(again);
      expectNoKey(again);
      await caller.hearEverythingOut();
      expectDemoStarted(await speak(world, caller, 'the demo'));
      await caller.hearEverythingOut();
      await untilScanned(shop, caller);

      const line = reviewTotal(SAMPLE);
      expect(await speak(world, caller, "I'm finished")).toEqual([line]);
      expect(shop.demoOf(caller).bill()?.state).toBe('READY');
      await expectQuietEnd(world, caller, line);
      await expectClosingWords(world, caller);
      expect(received(world, caller, 'dtmf')).toBe(0);
      expect(world.model.asked()).toEqual([]);
    },
  );
});
