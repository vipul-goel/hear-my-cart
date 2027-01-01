import type { InputMode } from '@hear-my-cart/contracts';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import type { SoloSignal, SoloSignalRefusal } from '../../../services/facade.js';
import { WORDS_AWAITED_MS } from '../controller/wordless-sound.js';
import type { DialogDeps } from '../types.js';
import type { SoloCall } from './index.js';
import {
  SCAN_AFTER_MS,
  SCAN_AT_LATEST_MS,
  SCAN_HELD_MS,
  SCAN_REST_MS,
  createScans,
  type Scans,
} from './scans.js';

/*
 * When the next item of a solo demo is scanned (docs/FEATURES.md, F06, "Solo mode"; docs/TEST_PLAN.md,
 * T02), by the scans of the solo dialog alone: what the call and the simulated cashier say is set by
 * the test, and time moves only on the fake scheduler. The simulated cashier here has five items to
 * scan. The scans on a whole call are tested in `scans-in-a-call.test.ts`.
 */

const ITEMS = 5;
const HOUR = 3_600_000;

function broken(): never {
  throw new Error('a fault whose words no log line may hold');
}

/** What the scans read. The test changes it. */
interface World {
  spokenBy: () => number;
  over: () => boolean;
  pending: () => unknown;
  open: () => unknown;
  mode: () => InputMode;
  /** How many lines wait in the speech queue. */
  waiting: () => number;
  paused: () => boolean;
  workingOut: () => boolean;
  readingOver: () => boolean;
  /** What the simulated cashier does with a signal; it scans its list by default. */
  answer: (signal: SoloSignal) => Result<null, SoloSignalRefusal>;
}

interface Given {
  readonly signal: SoloSignal;
  readonly at: number;
}

interface Alone {
  readonly scans: Scans;
  readonly world: World;
  readonly scheduler: FakeScheduler;
  /** The signals given so far, oldest first, and how long after the start. */
  readonly given: () => Given[];
  /** The times of the signals to scan the next item. */
  readonly scanned: () => number[];
  /** The times of the signals for the review total. */
  readonly reviews: () => number[];
  readonly warned: string[];
  /** Moves time on to `ms` after the start. */
  readonly to: (ms: number) => Promise<void>;
}

/** The scans of a demo that has just begun, with nothing said. */
function begun(change: Partial<World> = {}, reads = true): Alone {
  const scheduler = createFakeScheduler(1_000_000);
  const start = scheduler.now();
  let left = ITEMS;
  let ready = false;
  const world: World = {
    spokenBy: () => start,
    over: () => false,
    pending: () => null,
    open: () => null,
    mode: () => 'conversation',
    waiting: () => 0,
    paused: () => false,
    workingOut: () => false,
    readingOver: () => true,
    answer: (signal) => {
      if (signal === 'scanNext') {
        if (left === 0) return err('allScanned');
        left -= 1;
        return ok(null);
      }
      if (left > 0) return err('stillScanning');
      if (ready) return err('alreadyReady');
      ready = true;
      return ok(null);
    },
    ...change,
  };
  const given: Given[] = [];
  const deps = {
    clock: scheduler,
    scheduler,
    facades: {
      request: { open: () => world.open() },
      session: {
        soloSignal: (signal: SoloSignal) => {
          given.push({ signal, at: scheduler.now() - start });
          return world.answer(signal);
        },
      },
    },
  } as unknown as DialogDeps;
  const call = {
    session: {
      get ended(): boolean {
        return world.over();
      },
      gate: { pending: () => world.pending() },
      input: { mode: () => world.mode() },
      speech: { waiting: () => world.waiting() },
      paused: () => world.paused(),
    },
    spokenBy: () => world.spokenBy(),
    workingOut: () => world.workingOut(),
    ...(reads ? { readingOver: () => world.readingOver() } : {}),
    say: broken,
  } as unknown as SoloCall;
  const warned: string[] = [];
  const scans = createScans(deps, (event) => {
    warned.push(event);
  });
  scans.begin(call);
  const timesOf = (asked: SoloSignal): number[] =>
    given.filter(({ signal }) => signal === asked).map(({ at }) => at);
  return {
    scans,
    world,
    scheduler,
    given: () => [...given],
    scanned: () => timesOf('scanNext'),
    reviews: () => timesOf('reviewTotal'),
    warned,
    to: (ms) => scheduler.advanceByAsync(start + ms - scheduler.now()),
  };
}

/** The clock time `ms` after the start. */
const after = (ms: number): number => 1_000_000 + ms;

const pending = (): unknown => ({ subject: {} });

/** The scans of a caller who does nothing: one each second, and the last look finds none left. */
const UNDISTURBED = [1_000, 2_000, 3_000, 4_000, 5_000, 6_000];

describe('[T02][F06] the simulated cashier scans one item after the other', () => {
  it('[T02][F06] the times: a second between items, a quarter of one while something holds a scan back or the caller is finished, and 20 seconds for noise', () => {
    expect([SCAN_AFTER_MS, SCAN_HELD_MS, SCAN_REST_MS, SCAN_AT_LATEST_MS]).toEqual([
      1_000, 250, 250, 20_000,
    ]);
  });

  it('[T02][F06] nothing is said and the caller does nothing: an item each second, until nothing is left to scan; no review total, and no timer is left', async () => {
    const a = begun();
    expect(a.given(), 'as the demo starts').toEqual([]);
    await a.to(999);
    expect(a.scanned()).toEqual([]);
    await a.to(HOUR);
    expect(a.scanned()).toEqual(UNDISTURBED);
    expect(a.reviews()).toEqual([]);
    expect(a.warned).toEqual([]);
    expect(a.scheduler.pendingCount()).toBe(0);
  });

  it('[T02][F06] without a reading of the bill to ask, the same', async () => {
    const a = begun({}, false);
    await a.to(HOUR);
    expect(a.scanned()).toEqual(UNDISTURBED);
  });

  it('[T02][F06] a line said for each scan: the next one a second after that line is over', async () => {
    let over = after(5_500);
    const a = begun({ spokenBy: () => over });
    const answer = a.world.answer;
    a.world.answer = (signal) => {
      over = a.scheduler.now() + 3_000;
      return answer(signal);
    };
    await a.to(HOUR);
    expect(a.scanned()).toEqual([6_500, 10_500, 14_500, 18_500, 22_500, 26_500]);
  });

  it('[T02][F06] more is said while the scan waits: a second after that is over too', async () => {
    const a = begun({ spokenBy: () => after(3_000) });
    await a.to(3_500);
    a.world.spokenBy = () => after(6_000);
    await a.to(6_999);
    expect(a.scanned()).toEqual([]);
    await a.to(7_000);
    expect(a.scanned()).toEqual([7_000]);
  });

  it('[T02][F06][F10] a line reported as finished: a second after the report, never sooner', async () => {
    const a = begun({ spokenBy: () => after(9_000) });
    await a.to(2_000);
    a.world.spokenBy = () => after(2_000);
    a.scans.lineFinished();
    await a.to(2_999);
    expect(a.scanned()).toEqual([]);
    await a.to(3_000);
    expect(a.scanned()).toEqual([3_000]);
  });
});

/** Something that holds the scans back for as long as it lasts, whatever else happens. */
interface Hold {
  readonly name: string;
  readonly on: (world: World) => void;
  readonly off: (world: World) => void;
}

const CALLERS_STEPS: readonly Hold[] = [
  {
    name: 'a readback or an offer to withdraw waits for its answer',
    on: (world) => (world.pending = pending),
    off: (world) => (world.pending = () => null),
  },
  {
    name: 'a request is open',
    on: (world) => (world.open = pending),
    off: (world) => (world.open = () => null),
  },
  {
    name: 'the keypad menu is open',
    on: (world) => (world.mode = () => 'menu'),
    off: (world) => (world.mode = () => 'conversation'),
  },
  {
    name: 'a digit entry is open',
    on: (world) => (world.mode = () => 'quantityDigits'),
    off: (world) => (world.mode = () => 'conversation'),
  },
];

const CALLS_STEPS: readonly Hold[] = [
  {
    name: 'what the caller said is being worked out',
    on: (world) => (world.workingOut = () => true),
    off: (world) => (world.workingOut = () => false),
  },
  {
    name: 'a line waits to be sent',
    on: (world) => (world.waiting = () => 1),
    off: (world) => (world.waiting = () => 0),
  },
  {
    name: 'the reading of the bill has something left to say',
    on: (world) => (world.readingOver = () => false),
    off: (world) => (world.readingOver = () => true),
  },
];

describe('[T02][F06] what holds a scan back', () => {
  it.each([...CALLERS_STEPS, ...CALLS_STEPS])(
    '[T02][F06] $name: no scan however long it lasts, and the next one a second after it was seen to be over; the scans then go on',
    async ({ on, off }) => {
      const a = begun();
      await a.to(1_500);
      on(a.world);
      await a.to(600_100);
      expect(a.scanned(), 'while it lasts').toEqual([1_000]);
      off(a.world);
      // It is looked at every quarter of a second: the look at 600 250 finds it over.
      await a.to(601_249);
      expect(a.scanned()).toEqual([1_000]);
      await a.to(601_250);
      expect(a.scanned()).toEqual([1_000, 601_250]);
      await a.to(HOUR);
      expect(a.scanned()).toHaveLength(ITEMS + 1);
    },
  );

  it.each([...CALLERS_STEPS, ...CALLS_STEPS])(
    '[T02][F06] $name again before that second is over: the scan waits for it again',
    async ({ on, off }) => {
      const a = begun();
      on(a.world);
      await a.to(2_100);
      off(a.world);
      await a.to(3_000);
      on(a.world);
      await a.to(9_100);
      expect(a.scanned()).toEqual([]);
      off(a.world);
      await a.to(10_249);
      expect(a.scanned()).toEqual([]);
      await a.to(10_250);
      expect(a.scanned()).toEqual([10_250]);
    },
  );

  it('[T02][F06] a key or words of the caller: a second after them', async () => {
    const a = begun();
    await a.to(900);
    a.scans.input(false);
    await a.to(1_899);
    expect(a.scanned()).toEqual([]);
    await a.to(1_900);
    expect(a.scanned()).toEqual([1_900]);
  });

  it('[T02][F06] speech that has begun, with no words so far: not until no words can come of it any more, and a second after that', async () => {
    const a = begun();
    await a.to(900);
    a.scans.input(true);
    await a.to(900 + WORDS_AWAITED_MS + SCAN_AFTER_MS - 1);
    expect(a.scanned()).toEqual([]);
    await a.to(900 + WORDS_AWAITED_MS + SCAN_AFTER_MS);
    expect(a.scanned()).toEqual([6_900]);
  });

  it('[T02][F06] speech that has begun, and then its words: a second after the words', async () => {
    const a = begun();
    await a.to(900);
    a.scans.input(true);
    await a.to(2_500);
    a.scans.input(false);
    a.scans.takenUp();
    await a.to(3_499);
    expect(a.scanned()).toEqual([]);
    await a.to(3_500);
    expect(a.scanned()).toEqual([3_500]);
  });

  it('[T02][F03][F06] a sound while speech is paused is not for the call and holds nothing back; a key does', async () => {
    const a = begun({ paused: () => true });
    await a.to(900);
    a.scans.input(true);
    await a.to(1_000);
    expect(a.scanned()).toEqual([1_000]);
    await a.to(1_900);
    a.scans.input(false);
    await a.to(2_899);
    expect(a.scanned()).toEqual([1_000]);
    await a.to(2_900);
    expect(a.scanned()).toEqual([1_000, 2_900]);
  });

  it('[T02][F06] whether speech is paused cannot be read: the sound counts as the caller', async () => {
    const a = begun({ paused: broken });
    await a.to(900);
    a.scans.input(true);
    await a.to(6_899);
    expect(a.scanned()).toEqual([]);
    expect(a.warned).toEqual([]);
  });
});

describe('[T02][F06] noise near the phone cannot stop the scans for ever', () => {
  /** A sound every 900 ms from `from` until `until`, each taken up as nothing. */
  async function noise(a: Alone, from: number, until: number, words: boolean): Promise<void> {
    for (let at = from; at < until; at += 900) {
      await a.to(at);
      a.scans.input(words);
    }
  }

  it.each([
    { name: 'sounds with no words', words: true },
    { name: 'words that the call cannot take up', words: false },
  ])(
    '[T02][F06] $name, without an end: an item is scanned 20 seconds after the first, and so each time',
    async ({ words }) => {
      const a = begun();
      await noise(a, 500, 50_000, words);
      // The first scan comes 20 s after the sound at 500, and the next 20 s after the sound that
      // follows it, at 21 200.
      expect(a.scanned()).toEqual([20_500, 41_200]);
      expect(a.warned).toEqual([]);
    },
  );

  it('[T02][F06] the 20 seconds count from the end of a line that was being said: a caller who only makes sounds hears it out first', async () => {
    const a = begun({ spokenBy: () => after(10_000) });
    await noise(a, 500, 29_600, true);
    expect(a.scanned()).toEqual([]);
    await a.to(30_000);
    expect(a.scanned()).toEqual([30_000]);
  });

  it('[T02][F06] words that are worked out without an end hold it for 10 seconds more, and what the call answers to each sound and a reading that is never over no longer than that', async () => {
    const a = begun({ workingOut: () => true, waiting: () => 1, readingOver: () => false });
    a.world.spokenBy = () => a.scheduler.now() + 3_000;
    a.scans.input(false);
    await a.to(32_999);
    expect(a.scanned()).toEqual([]);
    await a.to(33_000);
    expect(a.scanned()).toEqual([33_000]);
  });

  it('[T02][F06] with no words being worked out, what the call answers and a reading that is never over do not hold it longer', async () => {
    const a = begun({ waiting: () => 1, readingOver: () => false });
    a.world.spokenBy = () => a.scheduler.now() + 3_000;
    a.scans.input(false);
    await a.to(22_999);
    expect(a.scanned()).toEqual([]);
    await a.to(23_000);
    expect(a.scanned()).toEqual([23_000]);
  });

  it('[T02][F06] words that are still worked out after those 20 seconds: no scan into them, and the answer to them is heard out', async () => {
    const a = begun();
    // 18 seconds of speech, and the model takes 3 for it.
    await noise(a, 500, 18_500, true);
    await a.to(18_500);
    a.scans.input(false);
    a.world.workingOut = () => true;
    await a.to(21_500);
    expect(a.scanned(), 'while they are worked out').toEqual([]);
    a.world.workingOut = () => false;
    a.world.spokenBy = () => after(25_000);
    a.scans.takenUp();
    await a.to(25_999);
    expect(a.scanned(), 'while the answer is said').toEqual([]);
    await a.to(26_000);
    expect(a.scanned()).toEqual([26_000]);
  });

  it('[T02][F06] and such words that come to nothing: the scan follows once they are worked out', async () => {
    const a = begun();
    await noise(a, 500, 18_500, true);
    await a.to(18_500);
    a.scans.input(false);
    a.world.workingOut = () => true;
    await a.to(21_400);
    expect(a.scanned()).toEqual([]);
    a.world.workingOut = () => false;
    await a.to(21_500);
    expect(a.scanned()).toEqual([21_500]);
  });

  it('[T02][F06] noise whose words are worked out again and again, each in place of the one before: a scan 10 seconds after the 20 at the latest, and so each time', async () => {
    const a = begun({ workingOut: () => true });
    await noise(a, 500, 70_000, false);
    // The first sound is at 500; the one that follows the first scan is at 31 100.
    expect(a.scanned()).toEqual([30_500, 61_100]);
    expect(a.warned).toEqual([]);
  });

  it('[T02][F06] an input that the call took up was no noise: a caller who asks one thing after the other is waited for each time', async () => {
    const a = begun();
    for (let at = 500; at < 120_000; at += 900) {
      await a.to(at);
      a.scans.input(true);
      a.scans.input(false);
      a.scans.takenUp();
    }
    expect(a.scanned()).toEqual([]);
    await a.to(HOUR);
    expect(a.scanned()).toHaveLength(ITEMS + 1);
  });

  it.each(CALLERS_STEPS)(
    '[T02][F06] but while $name, no noise brings a scan, however long',
    async ({ on, off }) => {
      const a = begun();
      on(a.world);
      await noise(a, 500, 90_000, true);
      expect(a.scanned()).toEqual([]);
      off(a.world);
      await a.to(HOUR);
      expect(a.scanned()).toHaveLength(ITEMS + 1);
    },
  );

  it.each(CALLERS_STEPS)(
    '[T02][F06] $name for longer than that after the key that began it: what the call says as it ends is heard out, and a second more',
    async ({ on, off }) => {
      const a = begun();
      on(a.world);
      a.scans.input(false);
      await a.to(45_000);
      off(a.world);
      a.world.spokenBy = () => after(57_000);
      await a.to(57_999);
      expect(a.scanned()).toEqual([]);
      await a.to(58_000);
      expect(a.scanned()).toEqual([58_000]);
    },
  );
});

describe('[T02][F06] a caller who is finished before the last scan', () => {
  /** The caller says so `at` ms after the start, and the line for it takes 6 seconds to speak. */
  async function finished(at: number, change: Partial<World> = {}): Promise<Alone> {
    const a = begun(change);
    await a.to(at);
    a.scans.input(true);
    a.scans.input(false);
    a.world.spokenBy = () => after(at + 6_000);
    a.scans.finishWanted();
    return a;
  }

  it('[T02][F06] the rest is scanned every quarter of a second, with no wait for the line or the reading; the review total comes once, as soon as the line is over', async () => {
    const a = await finished(1_500);
    await a.to(7_499);
    expect(a.scanned()).toEqual([1_000, 1_750, 2_000, 2_250, 2_500, 2_750]);
    expect(a.reviews()).toEqual([]);
    await a.to(7_500);
    expect(a.reviews()).toEqual([7_500]);
    await a.to(HOUR);
    expect(a.given()).toHaveLength(7);
    expect(a.scheduler.pendingCount()).toBe(0);
    expect(a.warned).toEqual([]);
  });

  it('[T02][F06] the review total waits for the reading of the bill, and the scans do not', async () => {
    const a = await finished(500, { readingOver: () => false });
    await a.to(20_100);
    expect(a.scanned()).toEqual([750, 1_000, 1_250, 1_500, 1_750, 2_000]);
    expect(a.reviews()).toEqual([]);
    a.world.readingOver = () => true;
    await a.to(20_250);
    expect(a.reviews()).toEqual([20_250]);
  });

  it('[T02][F06] said twice: the same wish, and one review total', async () => {
    const a = await finished(500);
    await a.to(1_100);
    a.scans.input(false);
    a.scans.finishWanted();
    await a.to(HOUR);
    expect(a.scanned()).toEqual([750, 1_000, 1_350, 1_600, 1_850, 2_100]);
    expect(a.reviews()).toEqual([6_500]);
  });

  it('[T02][F06] a question meanwhile comes first: the scans wait for its answer and a second after it, the rest then follows promptly, and the review total still comes', async () => {
    const a = await finished(500);
    await a.to(1_100);
    expect(a.scanned()).toEqual([750, 1_000]);
    a.scans.input(true);
    await a.to(2_000);
    a.scans.input(false);
    a.scans.takenUp();
    a.world.workingOut = () => true;
    await a.to(3_000);
    a.world.workingOut = () => false;
    a.world.spokenBy = () => after(9_000);
    await a.to(9_999);
    expect(a.scanned(), 'until a second after the answer').toEqual([750, 1_000]);
    await a.to(HOUR);
    expect(a.scanned()).toEqual([750, 1_000, 10_000, 10_250, 10_500, 10_750]);
    expect(a.reviews()).toEqual([10_750]);
  });

  it('[T02][F06] a question once everything is scanned: the review total waits for its answer', async () => {
    const a = await finished(500);
    await a.to(3_000);
    a.scans.input(false);
    a.scans.takenUp();
    a.world.spokenBy = () => after(12_000);
    await a.to(11_999);
    expect(a.reviews()).toEqual([]);
    await a.to(HOUR);
    expect(a.reviews()).toEqual([12_000]);
  });

  it.each([1_100, 3_000])(
    '[T02][F06] a change asked for %s ms after the start ends the wish: what is left is scanned in its own time, and no review total comes by itself',
    async (at) => {
      const a = await finished(500);
      await a.to(at);
      const before = a.scanned().length;
      a.scans.input(false);
      a.scans.notFinished();
      a.world.spokenBy = () => after(at);
      await a.to(HOUR);
      expect(a.reviews()).toEqual([]);
      const rest = a.scanned().slice(before);
      expect(rest).toEqual(rest.map((_, index) => at + (index + 1) * SCAN_AFTER_MS));
      expect(a.scanned()).toHaveLength(ITEMS + 1);
      expect(a.scheduler.pendingCount()).toBe(0);
    },
  );

  it.each(CALLERS_STEPS)(
    '[T02][F06] while $name, neither the rest nor the review total comes',
    async ({ on, off }) => {
      const a = await finished(500);
      await a.to(1_100);
      on(a.world);
      await a.to(60_100);
      expect(a.scanned()).toEqual([750, 1_000]);
      off(a.world);
      await a.to(61_600);
      expect(a.scanned()).toHaveLength(ITEMS + 1);
      on(a.world);
      const reviews = a.reviews();
      await a.to(HOUR);
      expect(a.reviews()).toEqual(reviews);
    },
  );

  it('[T02][F06] noise cannot keep the review total away for ever either', async () => {
    const a = await finished(500);
    for (let at = 3_000; at < 40_000; at += 1_000) {
      await a.to(at);
      a.scans.input(true);
    }
    // The line that says so is over at 6 500, and the sound at 3 000 counts from there.
    expect(a.reviews()).toEqual([26_500]);
  });

  it('[T02][F06] but words that are still worked out after that are answered before it', async () => {
    const a = await finished(500);
    for (let at = 3_000; at <= 26_000; at += 1_000) {
      await a.to(at);
      a.scans.input(at < 26_000);
    }
    a.world.workingOut = () => true;
    await a.to(28_900);
    expect(a.reviews()).toEqual([]);
    a.world.workingOut = () => false;
    await a.to(HOUR);
    expect(a.reviews()).toEqual([29_000]);
  });

  it('[T02][F06] but the review total waits for the reading of the bill also after that', async () => {
    const a = await finished(500, { readingOver: () => false });
    for (let at = 3_000; at < 60_000; at += 1_000) {
      await a.to(at);
      a.scans.input(true);
    }
    expect(a.reviews()).toEqual([]);
    a.world.readingOver = () => true;
    await a.to(60_000);
    expect(a.reviews()).toHaveLength(1);
  });

  it('[T02][F06] said once everything was scanned and nothing is left to do: no signal comes of it', async () => {
    const a = begun();
    await a.to(HOUR);
    a.scans.finishWanted();
    a.scans.input(false);
    a.scans.takenUp();
    a.scans.lineFinished();
    a.scans.notFinished();
    await a.to(2 * HOUR);
    expect(a.scanned()).toEqual(UNDISTURBED);
    expect(a.reviews()).toEqual([]);
  });
});

describe('[T02][F06] reads and signals that fail', () => {
  it.each([
    { name: 'the gate', fail: (world: World) => (world.pending = broken) },
    { name: 'the open request', fail: (world: World) => (world.open = broken) },
    { name: 'the input mode', fail: (world: World) => (world.mode = broken) },
    { name: 'the speech queue', fail: (world: World) => (world.waiting = broken) },
    { name: 'the words being worked out', fail: (world: World) => (world.workingOut = broken) },
    { name: 'the reading of the bill', fail: (world: World) => (world.readingOver = broken) },
    { name: 'when the lines are over', fail: (world: World) => (world.spokenBy = broken) },
    { name: 'whether the call is over', fail: (world: World) => (world.over = broken) },
  ])(
    '[T02][F06] $name cannot be read: nothing is scanned, it is looked at again each second, logged once, and the scans go on once it can be',
    async ({ fail }) => {
      const a = begun();
      const held = { ...a.world };
      await a.to(1_500);
      fail(a.world);
      await a.to(30_500);
      expect(a.scanned()).toEqual([1_000]);
      expect(a.warned).toEqual(['soloScanUnclear']);
      Object.assign(a.world, held);
      await a.to(HOUR);
      expect(a.scanned().slice(0, 3)).toEqual([1_000, 31_000, 32_000]);
      expect(a.scanned()).toHaveLength(ITEMS + 1);
      expect(a.warned).toEqual(['soloScanUnclear']);
    },
  );

  it('[T02][F06] the simulated cashier cannot be asked: it is asked again each second, logged once, and the scans go on once it can be', async () => {
    const a = begun();
    const { answer } = a.world;
    a.world.answer = broken;
    await a.to(4_500);
    expect(a.scanned()).toEqual([1_000, 2_000, 3_000, 4_000]);
    expect(a.warned).toEqual(['soloScanFailed']);
    a.world.answer = answer;
    await a.to(HOUR);
    expect(a.scanned()).toHaveLength(4 + ITEMS + 1);
    expect(a.warned).toEqual(['soloScanFailed']);
    expect(a.scheduler.pendingCount()).toBe(0);
  });

  it('[T02][F06] a request of the caller reached the simulated cashier first: it refuses the scan, nothing is logged, and it is asked again a second later', async () => {
    const a = begun();
    const { answer } = a.world;
    a.world.answer = () => err('requestOpen');
    await a.to(1_500);
    a.world.answer = answer;
    await a.to(2_000);
    expect(a.scanned()).toEqual([1_000, 2_000]);
    expect(a.warned).toEqual([]);
  });
});

describe('[T02][F06] nothing is scanned any more', () => {
  const ENDS: readonly { readonly name: string; readonly end: (a: Alone) => void }[] = [
    {
      name: 'once the scans were stopped',
      end: ({ scans }) => {
        scans.stop();
      },
    },
    { name: 'once the call is over', end: ({ world }) => (world.over = () => true) },
    ...(['notSolo', 'basketClosed', 'alreadyReady'] as const).map((refusal) => ({
      name: `once the simulated cashier refused as ${refusal}`,
      end: ({ world }: Alone) => (world.answer = () => err(refusal)),
    })),
  ];

  it.each(ENDS)(
    '[T02][F06] $name: no signal after that, whatever the caller does, nothing logged, and no timer is left',
    async ({ end }) => {
      const a = begun();
      await a.to(1_500);
      end(a);
      await a.to(3_000);
      const given = a.given();
      expect(given.length).toBeLessThanOrEqual(2);
      expect(a.scheduler.pendingCount()).toBe(0);
      a.scans.input(true);
      a.scans.takenUp();
      a.scans.finishWanted();
      a.scans.lineFinished();
      a.scans.notFinished();
      await a.to(HOUR);
      expect(a.given()).toEqual(given);
      expect(a.warned).toEqual([]);
      expect(a.scheduler.pendingCount()).toBe(0);
    },
  );

  it('[T02][F06] also when what a scan brings about ends the call inside the signal', async () => {
    const a = begun();
    a.world.answer = () => {
      a.scans.stop();
      return ok(null);
    };
    await a.to(HOUR);
    expect(a.scanned()).toEqual([1_000]);
    expect(a.scheduler.pendingCount()).toBe(0);
  });
});
