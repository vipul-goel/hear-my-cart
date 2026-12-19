import { describe, expect, it } from 'vitest';

import {
  NOTHING_WAITING,
  NUMBER_A,
  ONE_COFFEE,
  PLAYBACK_UNCERTAIN,
  REQUEST_CANCELLED,
  SAMPLE,
  expectClosingWords,
  expectQuietEnd,
  expectTotal,
  menuActions,
  menuOpened,
  openRealShop,
  pressForReview,
  startDemo,
} from './helpers/index.js';

/*
 * A solo call on the app the server runs, with its own playback tracker, which never learns that a
 * readback finished (docs/TEST_PLAN.md, section 3; docs/FEATURES.md, F05 criterion 12 and section
 * 6.5). The call can converse, but no request can be sent, so 9 never has anything to review.
 */

/** The question for the new quantity in the keypad menu. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';

describe('[F06][T06] a solo call with the fail-closed playback tracker', () => {
  it('[F06][T06] a 1 after a readback in a demo sends nothing and the caller is told so; 9 has nothing reviewed at the readback, and once the request is cancelled it says that nothing is waiting; the bill stays at 1,140 rupees, and 8 gives the review total and ends the call after the quiet', async () => {
    const world = await openRealShop();
    expect(world.config.playbackTracker).toBe('fail-closed');
    const caller = await startDemo({ world }, NUMBER_A);
    for (const [key, line] of [
      ['#', menuOpened('Instant coffee, two packets')],
      ['1', menuActions('instant coffee')],
      ['1', NEW_QUANTITY],
    ] as const) {
      expect(await caller.press(key)).toEqual([line]);
      await caller.hearOut();
    }
    expect(await caller.press('1#')).toEqual([ONE_COFFEE.readback]);
    await caller.hearReadbackOut();
    expect(caller.heard()).toEqual([]);

    expect(await caller.press('1'), 'a correct 1').toEqual([
      PLAYBACK_UNCERTAIN,
      ONE_COFFEE.readback,
    ]);
    // At the readback 9 is no key of the simulated cashier. The call cannot tell that the readback
    // finished, so 9 gets the same words as the 1 above, as any key but 2 and star does, and the
    // request is read again (docs/keypad.md, "After a request is read back"). Nothing follows in the
    // quiet.
    const atReadback = await caller.press('9');
    await world.pass(world.config.timing.alertQuietMs);
    atReadback.push(...caller.heard());
    expect(atReadback, '9 at the readback').toEqual([PLAYBACK_UNCERTAIN, ONE_COFFEE.readback]);
    for (const line of atReadback) expect(line).not.toMatch(/\bsimulated cashier\b|\bbill\b/i);

    expect(await caller.press('2')).toEqual([REQUEST_CANCELLED]);
    await caller.hearOut();
    expect(await caller.press('9')).toEqual([NOTHING_WAITING]);
    await caller.hearOut();
    await expectTotal(caller, SAMPLE);

    const review = await pressForReview(caller, '8', SAMPLE);
    await expectQuietEnd(world, caller, review);
    await expectClosingWords(world, caller);
  });
});
