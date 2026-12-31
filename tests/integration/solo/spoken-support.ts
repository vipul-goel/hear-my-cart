import type { ScriptedPlaybackTracker } from '@hear-my-cart/server/voice/session';
import { expect } from 'vitest';

import { expectNoKey, speak } from '../staffed/spoken-support.js';
import {
  ONE_COFFEE,
  SENDING,
  askInDemo,
  expectDemoStarted,
  playingMs,
  untilScanned,
  type Caller,
  type Shop,
  type SpokenRequest,
  type WatchedDemo,
  type World,
} from './helpers/index.js';

/*
 * What the tests of a demo led by speech share: a demo started by words, and a caller who listens
 * while the time passes in small steps, so that a test sees when a line came and what the simulated
 * cashier had done by then.
 */

/** How closely a moment is found. */
export const STEP_MS = 250;

/** How the scripted tracker names a line. */
type LineId = NonNullable<Parameters<ScriptedPlaybackTracker['finish']>[0]>;

/** One line, and how long after the start of listening it was said. */
export interface HeardLine {
  readonly at: number;
  readonly line: string;
}

/**
 * A caller who listens. The lines play one after another at the pace of `playingMs`, and each is
 * reported as played when its time is over, as the platform does, while the clock runs on.
 */
export class Listener {
  readonly #world: World;
  readonly #caller: Caller;
  readonly #playing: { readonly id: LineId; readonly overAt: number }[] = [];
  readonly #known = new Set<LineId>();
  readonly lines: HeardLine[] = [];
  /** How long this caller has listened. */
  passed = 0;

  constructor(world: World, caller: Caller) {
    this.#world = world;
    this.#caller = caller;
    this.#take(caller.heard());
  }

  #tracker() {
    const tracker = this.#world.trackers()?.[this.#world.callers().indexOf(this.#caller)];
    if (tracker === undefined) throw new Error('The call has no scripted tracker.');
    return tracker;
  }

  #take(lines: readonly string[]): void {
    this.lines.push(...lines.map((line) => ({ at: this.passed, line })));
    const tracker = this.#tracker();
    for (const { id, text } of tracker.sent()) {
      if (this.#known.has(id)) continue;
      this.#known.add(id);
      if (tracker.answer(id) !== 'not-finished') continue;
      const from = Math.max(this.passed, this.#playing.at(-1)?.overAt ?? 0);
      this.#playing.push({ id, overAt: from + playingMs(text) });
    }
  }

  /** Takes in what a key or words brought. */
  note(lines: readonly string[]): void {
    this.#take(lines);
  }

  /** One step of time. */
  async #step(ms: number): Promise<void> {
    await this.#world.pass(ms);
    this.passed += ms;
    const tracker = this.#tracker();
    let over = false;
    for (;;) {
      const [line] = this.#playing;
      if (line === undefined || line.overAt > this.passed) break;
      this.#playing.shift();
      if (tracker.answer(line.id) !== 'not-finished') continue;
      tracker.finish(line.id);
      over = true;
    }
    if (over) await this.#world.settle();
    this.#take(this.#caller.heard());
  }

  /** So much time passes. */
  async pass(ms: number): Promise<void> {
    for (let left = ms; left > 0; left -= STEP_MS) await this.#step(Math.min(left, STEP_MS));
  }

  /** Time passes until the condition holds; fails when it does not within `mostMs`. */
  async until(done: () => boolean, mostMs: number, awaited: string): Promise<void> {
    const end = this.passed + mostMs;
    while (!done()) {
      if (this.passed >= end) throw new Error(`Not within ${String(mostMs)} ms: ${awaited}.`);
      await this.#step(STEP_MS);
    }
  }

  /** The first line that matches, or null. */
  find(pattern: RegExp): HeardLine | null {
    return this.lines.find(({ line }) => pattern.test(line)) ?? null;
  }

  /** Every line heard so far, as text. */
  text(): string[] {
    return this.lines.map(({ line }) => line);
  }
}

/** The line that says the simulated cashier has the request. */
export const RECEIPT = /\breceived your request\b/i;

/**
 * A caller dials in and says these words: a demo has begun, its first line was heard out, and its
 * simulated cashier has scanned every item.
 */
export async function demoBySpeech(
  shop: Shop,
  number: string,
  words = 'the demo',
): Promise<Caller> {
  const { world } = shop;
  const caller = await world.dial(number);
  await caller.hearEverythingOut();
  expectDemoStarted(await speak(world, caller, words));
  await caller.hearEverythingOut();
  await untilScanned(shop, caller);
  expect(caller.heard(), 'nothing more by itself').toEqual([]);
  return caller;
}

/** A request that was sent with a fresh 1. The line that it was received has just been said. */
export interface SentRequest {
  readonly shop: Shop;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  /** Listens from the receipt on: its times count from the moment the receipt line was sent. */
  readonly ear: Listener;
}

/** How often the simulated cashier decided something. */
export function reviewsOf({ actions }: WatchedDemo): number {
  return actions.filter((action) => action !== 'CardRendered').length;
}

/** Asks for the change, hears it read back and presses a fresh 1, and listens up to the receipt. */
export async function sendRequest(
  shop: Shop,
  caller: Caller,
  request: SpokenRequest = ONE_COFFEE,
): Promise<SentRequest> {
  const { world } = shop;
  const demo = shop.demoOf(caller);
  const before = reviewsOf(demo);
  await askInDemo(world, caller, request);
  await caller.hearReadbackOut();
  expect(caller.heard()).toEqual([]);
  const sent = await caller.press('1');
  expect(sent[0]).toBe(SENDING);
  for (
    let step = 0;
    ![...sent, ...caller.unobserved()].some((line) => RECEIPT.test(line));
    step += 1
  ) {
    if (step > 20) throw new Error('No line said that the request was received.');
    await world.pass(STEP_MS);
  }
  const ear = new Listener(world, caller);
  const receipt = [...sent, ...ear.text()].filter((line) => RECEIPT.test(line));
  expect(receipt, 'the receipt, once').toHaveLength(1);
  expectNoKey(receipt, 'the receipt names no key');
  expect(demo.cards.at(-1)?.status).toBe('DELIVERED');
  expect(reviewsOf(demo), 'not reviewed yet').toBe(before);
  return { shop, caller, demo, ear };
}

/** A demo, and one coffee instead of two asked for in it and sent. */
export async function demoWithRequest(
  shop: Shop,
  number: string,
  request: SpokenRequest = ONE_COFFEE,
): Promise<SentRequest> {
  return sendRequest(shop, await demoBySpeech(shop, number), request);
}
