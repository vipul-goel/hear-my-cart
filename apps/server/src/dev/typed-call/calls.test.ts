import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as AiModule from '../../ai/index.js';
import type { VoiceWiring } from '../../voice/plugin.js';
import type * as WiringModule from '../../wiring/index.js';
import { TYPED_CALL_CLOSES } from './protocol.js';
import {
  WORDS,
  closeAll,
  dial,
  isLinked,
  linkedCall,
  recordsOf,
  settle,
  startListening,
} from './test-support.js';

/*
 * What the typed calls of an app have in common: when it is built, how often, and what happens
 * when a part of it cannot be built. The factories are watched, and made to fail, as the app calls
 * them; everything else is the real app.
 */

const watched = vi.hoisted(() => ({
  wirings: 0,
  providers: 0,
  failProvider: false,
  failFacades: false,
}));

vi.mock('../../wiring/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof WiringModule>();
  return {
    ...original,
    createAppVoiceWiring: (
      ...given: Parameters<typeof original.createAppVoiceWiring>
    ): VoiceWiring => {
      watched.wirings += 1;
      const wiring = original.createAppVoiceWiring(...given);
      return {
        attach: (calls) => {
          wiring.attach(calls);
        },
        facadesFor: (call) => {
          if (watched.failFacades) throw new Error('no facades');
          return wiring.facadesFor(call);
        },
      };
    },
  };
});

vi.mock('../../ai/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof AiModule>();
  return {
    ...original,
    createIntentProvider: (...given: Parameters<typeof original.createIntentProvider>) => {
      watched.providers += 1;
      if (watched.failProvider) throw new Error('no provider');
      return original.createIntentProvider(...given);
    },
  };
});

afterEach(async () => {
  await closeAll();
  Object.assign(watched, { wirings: 0, providers: 0, failProvider: false, failFacades: false });
});

describe('[F10] what the typed calls of an app share', () => {
  it('[F10] nothing is built until the first typed call connects, and then it is kept for the next', async () => {
    const world = await startListening();
    // The phone calls' own provider is there from the start; their wiring is built elsewhere.
    expect([watched.wirings, watched.providers]).toEqual([0, 1]);
    const refused = await dial(world, { client: { origin: 'http://localhost' } }).catch(() => null);
    expect(refused).toBeNull();
    expect([watched.wirings, watched.providers]).toEqual([0, 1]);

    const { lane } = await linkedCall(world, 'Lane A');
    expect([watched.wirings, watched.providers]).toEqual([1, 2]);
    await linkedCall(world, 'Lane B');
    expect([watched.wirings, watched.providers]).toEqual([1, 2]);
    expect(isLinked(world, lane.label)).toBe(true);
  });

  it('[F10] when it cannot be built the socket is closed as failed, and the next call tries again', async () => {
    const world = await startListening();
    watched.failProvider = true;
    const first = await dial(world);
    expect(await first.closed).toEqual(TYPED_CALL_CLOSES.failed);
    expect(first.messages).toEqual([]);
    expect(recordsOf(world, 'typed calls could not be set up')).toHaveLength(1);
    expect(recordsOf(world, 'typed call connected')).toEqual([]);

    watched.failProvider = false;
    const second = await dial(world);
    await settle(world, second);
    expect(second.fresh()).toEqual([WORDS.welcome]);
  });

  it('[F10] a call whose facades cannot be built says what a phone call without them says, and ends', async () => {
    const world = await startListening();
    watched.failFacades = true;
    const terminal = await dial(world);
    await settle(world, terminal);
    expect(await terminal.closed).toEqual(TYPED_CALL_CLOSES.ended);
    expect(terminal.messages).toEqual([
      {
        type: 'line',
        line: 1,
        text: 'This is Hear My Cart, an automated AI assistant for a store simulation. The full conversation is not available yet. Goodbye.',
      },
      { type: 'end' },
    ]);
    expect(recordsOf(world, 'the facades of a call could not be built')).toHaveLength(1);
  });
});
