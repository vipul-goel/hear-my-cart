import { afterEach, describe, expect, it } from 'vitest';

import { cardsIn, type WatchedLane } from '../inject/test-support.js';
import {
  ASK_COFFEES,
  ASK_ONE_COFFEE,
  GUARD_MS,
  WORDS,
  closeAll,
  linkedCall,
  newRequestOn,
  pass,
  settle,
  startListening,
  types,
  type LiveWorld,
  type Terminal,
} from './test-support.js';

/*
 * A yes or a no typed at the terminal, over the real app and a real socket (docs/TEST_PLAN.md, T06). A
 * sentence that is typed is heard as one that is said, so it meets the consent gate by the same rule as
 * a spoken one: the question was shown to its end, the guard window has passed, the typing began after
 * that, and the call has said nothing since. What a 1 does is in `gate.test.ts`.
 */

afterEach(closeAll);

const NOT_YET = 'Nothing was sent yet. Let me ask again.';
const CANCELLED = 'Request cancelled. Nothing was sent.';

interface Asked {
  readonly world: LiveWorld;
  readonly terminal: Terminal;
  readonly lane: WatchedLane;
}

/** A linked call that has just been read "change two packets to one", not reported as shown. */
async function askedForOne(): Promise<Asked> {
  const world = await startListening();
  const { terminal, lane } = await linkedCall(world, 'Lane A');
  await types(world, terminal, ASK_ONE_COFFEE);
  await settle(world, terminal);
  expect(terminal.fresh()).toEqual([WORDS.coffeeReadback]);
  return { world, terminal, lane };
}

/** The latest reading of the question is reported as shown to its end, and the guard window passes. */
async function shown({ world, terminal }: Asked): Promise<void> {
  terminal.shown(terminal.numberOf(WORDS.coffeeReadback));
  await pass(world, GUARD_MS, terminal);
}

/** Types an answer, and gives it all the time it could need. What the call says for it. */
async function answers({ world, terminal }: Asked, words: string): Promise<string[]> {
  await types(world, terminal, words);
  await pass(world, 1_000, terminal);
  return terminal.fresh();
}

/** Once the question was shown to its end again, a typed yes sends the request. */
async function itStillCan(asked: Asked): Promise<void> {
  expect(cardsIn(asked.lane.messages), 'sent before').toEqual([]);
  await shown(asked);
  expect(await answers(asked, 'yes')).toContain(WORDS.sending);
  newRequestOn(asked.lane);
}

describe('[T06] a yes typed after the question was shown to its end', () => {
  it.each(['yes', 'Yes, please.', 'yes send it'])(
    '[T06] "%s" sends the request, once',
    async (words) => {
      const asked = await askedForOne();
      await shown(asked);
      expect(cardsIn(asked.lane.messages)).toEqual([]);
      expect(await answers(asked, words)).toContain(WORDS.sending);
      newRequestOn(asked.lane);
      // The same again finds nothing waiting, and no key does either.
      expect(await answers(asked, words)).toEqual([]);
      asked.terminal.press('1');
      await pass(asked.world, 1_000, asked.terminal);
      newRequestOn(asked.lane);
    },
  );
});

describe('[T06] a typed yes sends nothing, and the question comes again', () => {
  it('[T06] when the question was not reported as shown', async () => {
    const asked = await askedForOne();
    await pass(asked.world, 10_000, asked.terminal);
    expect(await answers(asked, 'yes')).toEqual([NOT_YET, WORDS.coffeeReadback]);
    await itStillCan(asked);
  });

  it('[T06] when its typing began before the question was shown to its end', async () => {
    const asked = await askedForOne();
    const { world, terminal } = asked;
    terminal.send({ type: 'typing' });
    await settle(world, terminal);
    await shown(asked);
    await pass(world, 2_000, terminal);
    terminal.say('yes');
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([NOT_YET, WORDS.coffeeReadback]);
    await itStillCan(asked);
  });

  it('[T06] when nothing told that typing had begun', async () => {
    const asked = await askedForOne();
    const { world, terminal } = asked;
    await shown(asked);
    terminal.say('yes');
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([NOT_YET, WORDS.coffeeReadback]);
    await itStillCan(asked);
  });

  it('[T06] when the call has answered something else since, and the question after it was not shown to its end', async () => {
    const asked = await askedForOne();
    await shown(asked);
    const said = await answers(asked, ASK_COFFEES);
    expect(said, 'the answer, and then the question').toHaveLength(2);
    expect(said.at(-1)).toBe(WORDS.coffeeReadback);
    expect(await answers(asked, 'yes')).toEqual([NOT_YET, WORDS.coffeeReadback]);
    await itStillCan(asked);
  });
});

describe('[T06] a typed no', () => {
  it.each([
    ['shown to its end', true],
    ['not reported as shown', false],
  ])(
    '[T06] cancels, with the question %s, and a yes after it sends nothing',
    async (_, wasShown) => {
      const asked = await askedForOne();
      if (wasShown) await shown(asked);
      expect(await answers(asked, 'no')).toEqual([CANCELLED]);
      await answers(asked, 'yes');
      expect(cardsIn(asked.lane.messages)).toEqual([]);
    },
  );
});
