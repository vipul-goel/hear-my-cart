import { describe, expect, it } from 'vitest';

import { expectCleanLog } from '../voice/voice-call.js';
import {
  NOTHING_WAITING,
  NUMBER_A,
  SAMPLE,
  SPEECH_PAUSED,
  SPEECH_RESUMED,
  aboutItem,
  menuActions,
  menuOpened,
  openRealShop,
  openShop,
  pressForReview,
  startDemo,
  type Caller,
  type World,
} from './helpers/index.js';

/*
 * What a solo call leaves in the log (docs/FEATURES.md, F06; docs/TEST_PLAN.md, T15): that messages
 * came, and nothing of what was said or pressed. The words are ones that no line of the server uses.
 */

const WHOLE = 'Is the pineapple marmalade dearer than the instant coffee?';
const BEGUN = 'and a trombone for';
const WHILE_PAUSED = 'My neighbour plays the xylophone.';
const OVER_A_LINE = 'the saxophone';
const WORDS = ['pineapple', 'marmalade', 'dearer', 'trombone', 'neighbour', 'xylophone'];

/** The relay messages of one type that the server noted for this call. */
function received(world: World, caller: Caller, type: string): number {
  return world.capture
    .records()
    .filter(
      ({ msg, call, relayType }) =>
        msg === 'relay message received' && call === caller.handle && relayType === type,
    ).length;
}

/** The scripted app, whose model the test answers for, and the app the server runs. */
const APPS: readonly { readonly app: string; readonly open: () => Promise<World> }[] = [
  {
    app: 'the app with the scripted tracker',
    open: async () => {
      const { world } = await openShop();
      world.model.whenAsked(
        WHOLE,
        aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
      );
      return world;
    },
  },
  { app: 'the app the server runs', open: openRealShop },
];

describe('[F06][T15] the log of a solo call', () => {
  it.each(APPS)(
    '[F06][T15] on $app, a caller speaks in a demo in whole, begun, paused and interrupting speech and presses keys and a quantity: each message is noted, and no word, key or digit of it is in the log',
    async ({ open }) => {
      const world = await open();
      const caller = await startDemo({ world }, NUMBER_A);
      const keysBefore = received(world, caller, 'dtmf');

      const answer = await caller.say(WHOLE);
      expect(answer, 'the words are answered').toHaveLength(1);
      expect(answer, 'they were used').not.toContain('I did not catch that. Please say it again.');
      await caller.hearOut();
      caller.relay.sendInfo({ name: 'clientSpeaking', value: OVER_A_LINE });
      expect(await caller.sayUnfinished(BEGUN)).toEqual([]);
      expect(await caller.interrupt()).toEqual([]);
      await world.pass(10_000);
      expect(caller.heard()).toEqual([]);

      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      await caller.hearOut();
      expect(await caller.say(WHILE_PAUSED)).toEqual([]);
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
      await caller.hearOut();

      expect(await caller.press('9')).toEqual([NOTHING_WAITING]);
      await caller.hearOut();
      expect(await caller.press('#')).toEqual([menuOpened('Instant coffee, two packets')]);
      await caller.hearOut();
      expect(await caller.press('1')).toEqual([menuActions('instant coffee')]);
      await caller.hearOut();
      expect(await caller.press('1')).toHaveLength(1);
      await caller.hearOut();
      // No document says how thirty-five is written in a readback, with or without a hyphen.
      const readback = await caller.press('35#');
      expect(readback).toHaveLength(1);
      expect(readback[0], 'the digits were read').toMatch(/\bto thirty.five\b/);
      expect(await caller.press('2')).toHaveLength(1);
      await caller.hearOut();
      await pressForReview(caller, '8', SAMPLE);

      const keys = '**9#1135#28';
      expect(received(world, caller, 'dtmf') - keysBefore, 'each key was noted').toBe(keys.length);
      expect(received(world, caller, 'prompt'), 'so was each piece of speech').toBe(3);
      expect(received(world, caller, 'interrupt')).toBe(1);
      expect(
        received(world, caller, 'info'),
        'the start and the end of the first sentence, and the event over a line',
      ).toBe(3);
      expectCleanLog(world.capture, [...WORDS, WHOLE, BEGUN, WHILE_PAUSED, OVER_A_LINE]);
    },
  );

  it('[F06][T15] the check fails for a word or a key of the caller in the log', async () => {
    const { world } = await openShop();
    await startDemo({ world }, NUMBER_A);
    expectCleanLog(world.capture, WORDS);
    for (const leaked of [WHILE_PAUSED, 'the key was 9']) {
      const lines = world.capture.lines.length;
      world.capture.destination.write(`${JSON.stringify({ level: 30, time: 1, msg: leaked })}\n`);
      expect(() => {
        expectCleanLog(world.capture, WORDS);
      }, leaked).toThrow();
      (world.capture.lines as string[]).length = lines;
    }
    expectCleanLog(world.capture, WORDS);
  });
});
