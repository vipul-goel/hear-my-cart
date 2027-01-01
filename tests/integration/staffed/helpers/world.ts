import type { BasketScope } from '@hear-my-cart/domain/effects';
import type { FakeScheduler } from '@hear-my-cart/domain/testing';
import type { FakeIntentProvider } from '@hear-my-cart/server/ai';
import type { AppConfig } from '@hear-my-cart/server/config';
import type { LineCapture } from '@hear-my-cart/server/logging';
import { registerServicesOf } from '@hear-my-cart/server/register';
import type {
  CommitFault,
  FaultSwitch,
  ReceiptFault,
  RegisterServices,
} from '@hear-my-cart/server/services';
import type { ScriptedPlaybackTracker } from '@hear-my-cart/server/voice/session';
import { expect } from 'vitest';

import {
  callsThatRead,
  type CallsThatRead,
} from '../../../../apps/server/test/spec/dialog/reading-support.js';
import { ITEMS, type DemoItem } from '../../../e2e/register/demo-data.js';
import { DEFAULT_SEED, DEFAULT_START_MS, createTestApp } from '../../../support/harness.js';
import { createScriptedVoiceApp } from '../../../support/mock-relay-caller/index.js';
import { localVoiceEnv } from '../../voice/voice-call.js';
import {
  Caller,
  callSidFor,
  presentRelayCredentials,
  type PhoneHost,
  type RelayAttempt,
  type RelayCredentials,
} from './caller.js';
import {
  Cashier,
  RegisterTab,
  type ReceivedFrame,
  type RegisterClose,
  type RegisterHost,
} from './cashier.js';
import { createTappedApp, type EventTap } from './event-tap.js';
import { ScriptedModel } from './model.js';
import { Pump } from './pump.js';
import { CODE_PROMPT, CONNECTED, WAITING_FOR_CASHIER, WELCOME, laneReadback } from './words.js';

/*
 * One shop: a server with its register and its phone line, the cashiers at its lanes, the callers on
 * the phone, and one clock that moves only when a test moves it.
 */

/**
 * The server a test runs on.
 * - `scripted`: the whole server with a playback tracker the test finishes, which a fresh 1 needs.
 * - `failClosed`: the real app. Its default tracker never takes a readback as finished, so no request
 *   can be sent on it unless `env` sets `PLAYBACK_TRACKER` to `event`. Its model cannot be scripted.
 * - `tappedEvents`: as `scripted`, with a tap on the register events on their way to the calls
 *   (`World.eventsOf`). Cashiers and calls reach it at two addresses.
 */
export type AppKind = 'scripted' | 'failClosed' | 'tappedEvents';

/** What a test may choose about its server. Every choice has a default. */
export interface WorldOptions {
  /** Default: `scripted`. */
  readonly app?: AppKind;
  /** Settings on top of local mode with the full conversation. */
  readonly env?: Readonly<Record<string, string>>;
  /** Seed of the server's random source. Default: a fixed value. */
  readonly seed?: number;
  /** Start of the server's clock. Default: a fixed time. */
  readonly startMs?: number;
  /**
   * True for shoppers who turn the reading off once their bill was read out after the link
   * (`openParty`): an alert is told only to a shopper who has turned the reading down. Not in the app
   * `failClosed`. Default: every item is read, as on every call that nothing was said on.
   */
  readonly readsNothing?: boolean;
}

interface Server {
  readonly origin: string;
  readonly registerOrigin: string;
  readonly config: AppConfig;
  readonly capture: LineCapture;
  readonly scheduler: FakeScheduler;
  readonly services: RegisterServices;
  readonly intents: FakeIntentProvider | null;
  readonly trackers: () => readonly ScriptedPlaybackTracker[] | null;
  readonly tap: ((scope: BasketScope) => EventTap) | null;
  /** The reading of each call; null where a test cannot reach it. */
  readonly reading: CallsThatRead | null;
  close(): Promise<void>;
}

async function startServer(options: WorldOptions): Promise<Server> {
  const env = { ...localVoiceEnv('full'), ...options.env };
  const { seed = DEFAULT_SEED, startMs = DEFAULT_START_MS } = options;
  // Only for shoppers who turn the reading off: every other call has the flow of the server itself.
  const reading = options.readsNothing === true ? callsThatRead() : null;
  const ofTheTest = reading === null ? {} : { flow: reading.flow };
  switch (options.app ?? 'scripted') {
    case 'scripted': {
      const app = await createScriptedVoiceApp({ env, seed, startMs, register: {}, ...ofTheTest });
      return { ...app, registerOrigin: app.origin, tap: null, reading };
    }
    case 'failClosed': {
      if (reading !== null) throw new Error('No test reaches the reading of the real app.');
      const app = await createTestApp({ env, seed, startMs });
      const { origin, config, capture, scheduler } = app;
      return {
        origin,
        registerOrigin: origin,
        config,
        capture,
        scheduler,
        services: registerServicesOf(app.app.fastify),
        intents: null,
        trackers: () => null,
        tap: null,
        reading,
        close: () => app.close(),
      };
    }
    case 'tappedEvents': {
      const app = await createTappedApp({ env, seed, startMs, ...ofTheTest });
      const { voice, services, registerOrigin, tap } = app;
      return { ...voice, services, registerOrigin, tap, reading, close: () => app.close() };
    }
  }
}

/** What a lane opens with: the sample bill, nothing, or these items, each scanned so many times. */
export type OpeningBill =
  'sample' | 'empty' | readonly { readonly item: DemoItem; readonly quantity: number }[];

/** Lane B's bill in `openTwoLanes`: two filter coffees, 52000 paise. Lane A holds none of it. */
export const BILL_B: OpeningBill = Object.freeze([
  Object.freeze({ item: ITEMS.filterCoffee, quantity: 2 }),
]);
/** The total of the sample bill, which lane A opens with in `openTwoLanes`, in paise. */
export const TOTAL_A = 114_000;
/** The total of `BILL_B`, in paise. */
export const TOTAL_B = 52_000;

/** The callers' numbers: reserved for tests. */
export const NUMBER_A = '+14155550101';
export const NUMBER_B = '+14155550102';
export const NUMBER_C = '+14155550103';

/** A cashier and the caller linked to the lane. */
export interface Party {
  readonly cashier: Cashier;
  readonly caller: Caller;
}

/** What came of presenting a cookie: how the server closed the socket, or the frames it sent. */
export interface CookieAttempt {
  readonly accepted: boolean;
  readonly close: RegisterClose | null;
  readonly frames: readonly ReceivedFrame[];
}

/** A settle that has not come to rest after this many rounds is a loop, not a slow answer. */
const MOST_ROUNDS = 100;

/** One server with its cashiers and callers. `openWorld` makes it, and closes it after the test. */
export class World implements RegisterHost, PhoneHost {
  readonly origin: string;
  readonly registerOrigin: string;
  readonly config: AppConfig;
  readonly capture: LineCapture;
  /** The raw clock. Move the time with `pass`, which keeps the heartbeats going. */
  readonly scheduler: FakeScheduler;
  readonly services: RegisterServices;
  /** The language model's answers. */
  readonly model: ScriptedModel;

  readonly #options: WorldOptions;
  readonly #server: Server;
  readonly #pump: Pump;
  readonly #cashiers: Cashier[] = [];
  readonly #callers: Caller[] = [];
  readonly #strangers: RegisterTab[] = [];
  readonly #foreignCookies: string[] = [];
  readonly #foreignRelays: RelayCredentials[] = [];
  readonly #screenProblems: string[] = [];
  /** The cashiers whose receipts a fault set here delays or drops. */
  readonly #receiptsHeld = new Set<Cashier>();
  readonly #firstCall: number;
  #closing: Promise<void> | null = null;

  constructor(server: Server, options: WorldOptions, firstCall: number) {
    this.#server = server;
    this.#options = options;
    this.#firstCall = firstCall;
    this.origin = server.origin;
    this.registerOrigin = server.registerOrigin;
    this.config = server.config;
    this.capture = server.capture;
    this.scheduler = server.scheduler;
    this.services = server.services;
    this.model = new ScriptedModel(server.intents, server.config.timing.modelTimeoutMs);
    this.#pump = new Pump(server.scheduler);
  }

  /** Every cashier who opened a lane here, oldest first. */
  cashiers(): readonly Cashier[] {
    return [...this.#cashiers];
  }

  /** Every caller who dialled in here, oldest first. */
  callers(): readonly Caller[] {
    return [...this.#callers];
  }

  /** The scripted trackers of the calls, oldest first; null in the real app. */
  trackers(): readonly ScriptedPlaybackTracker[] | null {
    return this.#server.trackers();
  }

  /* Cashiers and callers */

  /** A cashier opens a lane as the page does, with a bill made by commands on the socket. */
  async openLane(bill: OpeningBill = 'sample'): Promise<Cashier> {
    const cashier = await Cashier.open(this);
    this.#cashiers.push(cashier);
    if (bill === 'sample') {
      expect(await cashier.loadSample(), 'the sample was loaded').toEqual(APPLIED);
    } else if (bill !== 'empty') {
      for (const { item, quantity } of bill) {
        for (let scanned = 0; scanned < quantity; scanned += 1) {
          expect(await cashier.scan(item), `${item.label} was scanned`).toEqual(APPLIED);
        }
      }
    }
    return cashier;
  }

  /** A caller dials in from a number. The welcome has been said and observed. */
  async dial(number: string): Promise<Caller> {
    const callSid = callSidFor(this.#firstCall + this.#callers.length);
    const caller = await Caller.dial(this, number, callSid);
    this.#callers.push(caller);
    await this.settle();
    expect(caller.heard(), 'the first line of a call').toEqual([WELCOME]);
    return caller;
  }

  /**
   * Links a caller at the welcome menu to a lane: 2, a new code of the lane, 1, and the cashier's
   * Accept, with every line on the way checked. "Connected." is still playing afterwards.
   */
  async pair(cashier: Cashier, caller: Caller): Promise<Party> {
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode(), 'the code was issued').toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expect(await caller.press('1')).toEqual([WAITING_FOR_CASHIER]);
    expect(await cashier.acceptPair(), 'the caller was accepted').toEqual(APPLIED);
    expect(caller.heard()).toEqual([CONNECTED]);
    return { cashier, caller };
  }

  /** True when the shoppers here turn the reading of their bill off. */
  get readsNothing(): boolean {
    return this.#server.reading !== null;
  }

  /** From now on nothing of the bill is read to the caller by itself. The call says so. */
  async readNoMore(caller: Caller): Promise<string[]> {
    const { reading } = this.#server;
    if (reading === null) throw new Error('Open the world with { readsNothing: true } for this.');
    reading.reads(caller.handle, 'nothing');
    await this.settle();
    return caller.heard();
  }

  /* Time */

  /** Waits for a condition without moving the time. Fails at a deadline and names what it awaited. */
  waitFor(done: () => boolean, awaited: string): Promise<void> {
    return this.#pump.waitFor(done, awaited);
  }

  /**
   * Resolves once everything sent so far has been handled and answered on every socket, the timers
   * due now have run, and nothing more comes. The time does not move. A tab with automatic receipts
   * reports its new cards here, after the calls have said what they say to the sending itself.
   */
  async settle(): Promise<void> {
    let before = -1;
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      await this.#syncAll();
      await this.#pump.turn();
      await this.#syncAll();
      const activity = this.#activity();
      if (activity === before) {
        const receipts = this.#tabs().reduce((sum, tab) => sum + tab.flushReceipts(), 0);
        if (receipts === 0) return;
      }
      before = activity;
    }
    throw new Error('The world does not settle: every round brought something new.');
  }

  now(): number {
    return this.#pump.now();
  }

  /**
   * Settles, moves the clock on by exactly `ms` and settles. On the way every cashier with heartbeats
   * sends one at least every heartbeat interval, so no lane goes out of date by accident. The last
   * one is sent as the time has passed: once a cashier stops, the lane has exactly `staleAfterMs`.
   */
  async pass(ms: number): Promise<void> {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('Time passes in whole ms.');
    const { heartbeatMs } = this.config.timing;
    // What was sent without waiting reaches the server before the time moves, not after.
    await this.settle();
    for (let left = ms; left > 0; left -= heartbeatMs) {
      await this.#pump.advance(Math.min(left, heartbeatMs));
      for (const cashier of this.#cashiers) await cashier.beat();
      await this.settle();
    }
  }

  /** Moves the clock on to a time of the server's own, in epoch milliseconds. */
  async passUntil(time: number): Promise<void> {
    await this.pass(Math.max(0, time - this.#pump.now()));
  }

  #tabs(): RegisterTab[] {
    return this.#cashiers.flatMap((cashier) => cashier.tabs());
  }

  async #syncAll(): Promise<void> {
    await Promise.all([
      ...this.#tabs().map((tab) => tab.sync()),
      ...this.#callers.map((caller) => caller.relay.sync()),
    ]);
  }

  #activity(): number {
    return (
      this.#tabs().reduce((sum, tab) => sum + tab.received().length, 0) +
      this.#callers.reduce((sum, caller) => sum + caller.relay.messages().length, 0) +
      this.capture.lines.length
    );
  }

  /* Faults, through the register's own switch */

  #faults(): FaultSwitch {
    const { faults } = this.services;
    if (faults === null) throw new Error('The register has no fault switch.');
    return faults;
  }

  /**
   * Every later write of this lane is delayed, rejected, applied unconfirmed, or lost. An approval is
   * answered before its write; a change by hand is answered after it, so `post` a delayed one.
   */
  setCommitFault(cashier: Cashier, fault: CommitFault): void {
    this.#faults().setCommitFault(cashier.lane, fault);
  }

  /** Every later receipt of this lane is delayed, its answer with it, or dropped. */
  setReceiptFault(cashier: Cashier, fault: ReceiptFault): void {
    this.#faults().setReceiptFault(cashier.lane, fault);
    if (fault.kind === 'none') this.#receiptsHeld.delete(cashier);
    else this.#receiptsHeld.add(cashier);
  }

  /** The lane has no fault any more. What a fault already holds back stays held. */
  clearFaults(cashier: Cashier): void {
    this.#faults().clear(cashier.lane);
    this.#receiptsHeld.delete(cashier);
  }

  /**
   * True when a new card of this lane is bound to be reported as painted and the report to be taken
   * at once: a connected tab reports by itself, and no receipt fault was set here. It is read from
   * what the test has set up, never from the server.
   */
  receiptsComeThrough(cashier: Cashier): boolean {
    const reporting = cashier
      .tabs()
      .some(({ connected, receipts }) => connected && receipts === 'auto');
    return reporting && !this.#receiptsHeld.has(cashier);
  }

  /** The tap on this lane's present basket generation. Only in the app `tappedEvents`. */
  eventsOf(cashier: Cashier): EventTap {
    const { tap } = this.#server;
    if (tap === null) throw new Error("Open the world with { app: 'tappedEvents' } for its taps.");
    const { id, generation } = cashier.bill();
    return tap({ basketId: id, generation });
  }

  /* A restart, and what is left of the time before it */

  /**
   * The server restarts: this one closes, and the world given back has the same settings, another
   * seed and nothing else of it. Old values can then be presented to it.
   */
  async restart(): Promise<World> {
    const startMs = this.#pump.now() + 1_000;
    await this.close();
    const options = { ...this.#options, startMs, seed: (this.#options.seed ?? DEFAULT_SEED) + 1 };
    return startWorld(options, this.#firstCall + this.#callers.length);
  }

  /** Opens a register socket with a cookie this world did not give out for it. */
  async presentCookie(cookie: string): Promise<CookieAttempt> {
    const tab = new RegisterTab(this, 'A browser with an old cookie', cookie);
    this.#strangers.push(tab);
    this.#foreignCookies.push(cookie);
    const accepted = await tab.tryConnect();
    return { accepted, close: tab.closed, frames: tab.received() };
  }

  /** Opens a relay socket with the token and call identifier of another call. */
  async presentRelay(credentials: RelayCredentials): Promise<RelayAttempt> {
    this.#foreignRelays.push(credentials);
    const attempt = await presentRelayCredentials(this, credentials);
    await this.settle();
    return attempt;
  }

  /* The end */

  /** Every cookie given out or presented here, for the log check. */
  cookies(): readonly string[] {
    return [...this.#cashiers.map(({ cookie }) => cookie), ...this.#foreignCookies];
  }

  /** Every relay credential presented here, for the log check. */
  presentedRelays(): readonly RelayCredentials[] {
    return [...this.#foreignRelays];
  }

  /** Where a screen did not show what the register held as the world closed. */
  screenProblems(): readonly string[] {
    return [...this.#screenProblems];
  }

  /** Settles what is left, compares every screen with its register and closes everything. */
  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    try {
      await this.settle();
      this.#compareScreens();
    } finally {
      for (const tab of [...this.#tabs(), ...this.#strangers]) tab.terminate();
      for (const caller of this.#callers) caller.close();
      await this.#server.close();
    }
  }

  #compareScreens(): void {
    for (const cashier of this.#cashiers) {
      const held = this.services.store.current(cashier.lane)?.basket;
      if (held === undefined) continue;
      for (const tab of cashier.tabs().filter(({ connected }) => connected)) {
        const shown = tab.bill();
        const same =
          shown.id === held.id &&
          shown.generation === held.generation &&
          shown.revision === held.revision &&
          shown.totalPaise === held.totalPaise &&
          shown.state === held.state &&
          JSON.stringify(shown.lines) === JSON.stringify(held.lines);
        if (!same)
          this.#screenProblems.push(`${tab.name} does not show the bill its register holds`);
      }
    }
  }
}

/** The answer to a command that took effect. */
export const APPLIED = Object.freeze({ outcome: 'applied' });

/* Every world of the running test, until `takeWorlds` at its end. */
const worlds = new Set<World>();

/** Starts a server and its world. Tests use `openWorld`, which also sees to the end of the test. */
export async function startWorld(options: WorldOptions, firstCall = 0): Promise<World> {
  const world = new World(await startServer(options), options, firstCall);
  worlds.add(world);
  return world;
}

/** For the end of a test: every world of the test, which is then forgotten. */
export function takeWorlds(): World[] {
  const taken = [...worlds];
  worlds.clear();
  return taken;
}
