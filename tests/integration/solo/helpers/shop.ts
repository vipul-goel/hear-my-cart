import { DEFAULT_SEED, DEFAULT_START_MS } from '../../../support/harness.js';
import { expect, onTestFinished } from 'vitest';

import type { Caller } from '../../staffed/helpers/caller.js';
import {
  expectCleanServerLog,
  expectEveryLineObserved,
  expectEveryQuestionAnswered,
  expectFramesInOrder,
  expectNoAccidentalStaleness,
  expectNoReadingInAQuestion,
  expectRegistersApart,
} from '../../staffed/helpers/checks.js';
import { World, startWorld, takeWorlds } from '../../staffed/helpers/world.js';
import { localVoiceEnv } from '../../voice/voice-call.js';
import { createSoloApp, type SoloApp, type WatchedDemo } from './app.js';

/*
 * The shop of the solo tests: the world of the staffed tests (one clock, callers on the signed relay
 * socket, cashiers on the register socket), over an app in which 1 at the welcome starts a demo.
 *
 * The calls of `openShop` have the scripted playback tracker, which the test finishes, unless the test
 * asks for the event tracker: that one judges by the platform's reports, which the test then has to
 * send (`caller.relay.playOut`). Neither says anything about a live call. The calls of `openRealShop`
 * are those of the app the server runs, whose tracker never learns that a readback finished.
 */

export interface Shop {
  readonly world: World;
  /** Every demo a call started, oldest first. */
  readonly demos: () => readonly WatchedDemo[];
  /** The one demo of this call. */
  readonly demoOf: (caller: Caller) => WatchedDemo;
  /** How many simulated cashiers were ever built. */
  readonly simulatedCashiers: () => number;
}

/** A shop for this test. When the test is over, it is closed and checked. */
export async function openShop(
  env: Readonly<Record<string, string>> = {},
  { tracker = 'scripted' }: { readonly tracker?: 'scripted' | 'event' } = {},
): Promise<Shop> {
  const byEvents = tracker === 'event';
  const app = await createSoloApp({
    env: { ...localVoiceEnv('full'), ...(byEvents ? { PLAYBACK_TRACKER: 'event' } : {}), ...env },
    seed: DEFAULT_SEED,
    startMs: DEFAULT_START_MS,
    tracker: byEvents ? 'configured' : 'scripted',
  });
  const { voice, services, registerOrigin } = app;
  const trackers = () => (byEvents ? null : voice.trackers());
  const close = () => app.close();
  const world = new World(
    { ...voice, trackers, services, registerOrigin, tap: null, reading: null, close },
    {},
    0,
  );
  onTestFinished(({ task }) => endShop(world, app.demos(), task.result?.state === 'fail'));
  return shopOf(world, app);
}

function shopOf(world: World, app: SoloApp): Shop {
  return {
    world,
    demos: () => app.demos(),
    demoOf(caller) {
      const own = app.demos().filter(({ call }) => call === caller.handle);
      const [demo] = own;
      if (demo === undefined || own.length !== 1) throw new Error('The call has not one demo.');
      return demo;
    },
    simulatedCashiers: () => app.simulatedCashiers(),
  };
}

/**
 * The app the server runs, with its own composition and its own playback tracker. Its model cannot
 * be scripted and its demos cannot be seen from behind: there is only what the caller hears.
 */
export async function openRealShop(): Promise<World> {
  onTestFinished(({ task }) => {
    const [world] = takeWorlds();
    if (world === undefined) throw new Error('The world of this test is gone.');
    return endShop(world, [], task.result?.state === 'fail');
  });
  return startWorld({ app: 'failClosed' });
}

/** Words that would claim a payment. No message in any state may hold one. */
const PAYMENT = /\bpaid\b|\bpayment verified\b/i;

/** Closes the shop and, unless the test failed, checks what must hold at the end of every test. */
async function endShop(
  world: World,
  demos: readonly WatchedDemo[],
  failed: boolean,
): Promise<void> {
  await world.close();
  if (failed) return;
  expectEveryLineObserved(world);
  expectNoReadingInAQuestion(world);
  expectFramesInOrder(world);
  expectNoAccidentalStaleness(world);
  expectEveryQuestionAnswered(world);
  expectRegistersApart(world);
  expectCleanServerLog(world);
  for (const caller of world.callers()) {
    for (const line of caller.lines()) expect(line, 'a line about payment').not.toMatch(PAYMENT);
  }
  for (const demo of demos) {
    const ends = demo.cards.map(({ status }) => status);
    expect(ends, 'the simulated cashier never declines').not.toContain('DECLINED');
  }
}
