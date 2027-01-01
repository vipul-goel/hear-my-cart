import { setImmediate as nextTurn } from 'node:timers/promises';

import type { Basket, EnvSource, Intent, IntentRef, LaneLabel } from '@hear-my-cart/contracts';
import { defaultWebRoot } from '@hear-my-cart/server/app';
import type { ScriptedPlaybackTracker } from '@hear-my-cart/server/voice/session';
import type { BrowserContext, BrowserContextOptions, Browser } from '@playwright/test';

import {
  apartFromTheReading,
  linesOfTheReading,
  type SaidApart,
} from '../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import { expect, test as base } from '../../support/browser.js';
import {
  createMockRelayCaller,
  createScriptedVoiceApp,
  type MockRelayCaller,
  type RelayCall,
  type ScriptedRegisterApp,
} from '../../support/mock-relay-caller/index.js';
import { FRAME_WAIT_MS, RegisterPage, trackPageSockets } from '../register/register-page.js';
import { CONNECTED } from './words.js';

export * from '../register/demo-data.js';
export * from './words.js';
export { expect };

/*
 * A staffed checkout as it happens in a shop: a cashier works the register page in a real browser
 * while a caller is on the phone, on one server. The server is the scripted voice app with the
 * register on it (tests/support/mock-relay-caller/voice-app.ts): the real page, register services,
 * socket, pairing and conversation, joined by the server's own composition, with a playback tracker
 * the test finishes, which a fresh 1 needs. Each test has a server of its own.
 *
 * Time. The server's clock is a fake scheduler, and the page's timers are the browser's own. The
 * server's clock moves only in `pass`, never further than one heartbeat interval without a heartbeat
 * of every open page in between, so a bill is never out of date only because the test moved time.
 * Nothing waits for an amount of real time. Every wait is for a condition: something the page
 * shows, a frame its socket carried, or everything sent so far having been handled (`settle`).
 *
 * What a call says is checked as a whole: `heard` gives every line since it was last asked, so an
 * exact list leaves no room for another line, and a test that passes has observed every line.
 *
 * A linked call also reads its bill by itself (docs/FEATURES.md, F03). Those lines are told apart by
 * the log of the call, not by their words, and `read` gives them, under the same rule: a line that
 * the call read and no check asked for fails the test. So does one that it read between a question
 * and its yes (docs/TEST_PLAN.md, T06).
 */

const PUBLIC_BASE_URL = 'https://example.com';
/** Test values, built at run time. */
const ACCOUNT_SID = 'AC' + 'd'.repeat(32);
const SIGNING_SECRET = 'w'.repeat(40);

const ENV: EnvSource = Object.freeze({
  PUBLIC_BASE_URL,
  TWILIO_ACCOUNT_SID: ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: SIGNING_SECRET,
  VOICE_FLOW: 'full',
});

/** How long a line is taken to play: a second to start, and half a second for every word. */
const LINE_START_MS = 1_000;
const WORD_MS = 500;

function playingMs(line: string): number {
  return LINE_START_MS + line.trim().split(/\s+/u).length * WORD_MS;
}

/** One phone call, from the caller's side. */
export class PhoneCall {
  readonly call: RelayCall;
  readonly #shop: Shop;
  readonly #tracker: ScriptedPlaybackTracker;
  /** The name of the call in the server's log. */
  readonly #handle: string;
  #observed = 0;
  #observedRead = 0;
  /** How many lines the call had said when the caller last said something. */
  #linesAtSpeech = 0;

  constructor(shop: Shop, call: RelayCall, tracker: ScriptedPlaybackTracker, handle: string) {
    this.#shop = shop;
    this.call = call;
    this.#tracker = tracker;
    this.#handle = handle;
  }

  /**
   * Every line the call said since this was last asked, but for what it read of its bill by itself.
   * Like `read`, it fails when the call read a line between a question and its answer.
   */
  heard(): string[] {
    const lines = this.#apart().said.slice(this.#observed);
    this.#observed += lines.length;
    return lines;
  }

  /** Every line of its bill that the call read by itself since this was last asked. */
  read(): string[] {
    const lines = this.#apart().read.slice(this.#observedRead);
    this.#observedRead += lines.length;
    return lines;
  }

  #apart(): SaidApart {
    return apartFromTheReading(this.#shop.app.capture.records(), this.#handle, this.lines());
  }

  /** Every line the call has said, also what it read of its bill by itself. It observes none. */
  lines(): readonly string[] {
    return this.call.utterances();
  }

  /** True while a line sent to the caller has not been heard to its end. */
  playing(): boolean {
    return this.#tracker.sent().some(({ id }) => this.#tracker.answer(id) === 'not-finished');
  }

  /**
   * Nothing of the bill was read between a question and its yes. The log is known to show it: for
   * every yes that it holds, it holds a question before it.
   */
  expectNoReadingInAQuestion(): void {
    const records = this.#shop.app.capture.records();
    linesOfTheReading(records, this.#handle);
    let asked = false;
    for (const { call, event, gate } of records) {
      if (call !== this.#handle) continue;
      if (event === 'speechSent' && gate === true) asked = true;
      if (event !== 'consentGiven') continue;
      expect(asked, 'the log holds the question that a yes answered').toBe(true);
      asked = false;
    }
  }

  /** The caller presses keys, and hears what the call says to them. */
  async press(keys: string): Promise<string[]> {
    this.call.press(keys);
    await this.#shop.settle();
    return this.heard();
  }

  /**
   * The caller speaks, and hears what the call says to it. The first words after "Connected." come as
   * `speak` has them, because the call uses them only when it can tell that they began after the link.
   * Any other words come at once.
   */
  async say(text: string): Promise<string[]> {
    if (this.lines().lastIndexOf(CONNECTED) >= this.#linesAtSpeech) return this.speak(text);
    this.call.say(text);
    return this.#answered();
  }

  /**
   * The caller speaks as on a phone, and hears what the call says to it: the platform reports that
   * the caller began to speak, the time it takes to speak passes, and the words come after it. A yes
   * to a request counts only when the call can tell when it began.
   */
  async speak(text: string): Promise<string[]> {
    await this.call.speak(text, { pass: (ms) => this.#shop.pass(ms) });
    return this.#answered();
  }

  /** What the call says to words that have just come. */
  async #answered(): Promise<string[]> {
    this.#linesAtSpeech = this.lines().length;
    await this.#shop.settle();
    return this.heard();
  }

  /**
   * The caller hears every line sent so far to its end: the clock passes the time they take to
   * play, and then, not before, the tracker reports each as finished.
   */
  async hearOut(): Promise<void> {
    const playing = this.#tracker
      .sent()
      .filter(({ id }) => this.#tracker.answer(id) === 'not-finished');
    await this.#shop.pass(playing.reduce((sum, { text }) => sum + playingMs(text), 0));
    for (const { id } of playing) this.#tracker.finish(id);
    await this.#shop.settle();
  }

  /** The caller hears the readback out and lets the guard window pass: the next 1 is a fresh 1. */
  async hearReadbackOut(): Promise<void> {
    await this.hearOut();
    await this.#shop.pass(this.#shop.app.config.timing.consentGuardMs);
  }
}

/** A cashier's browser with a lane open on it. */
export interface Checkout {
  readonly reg: RegisterPage;
  readonly lane: LaneLabel;
}

/** How the language model answers one utterance, given the reference of the item it names. */
export interface ScriptedAnswer {
  /** The item's name as its candidate label gives it, for example "instant coffee". */
  readonly item: string;
  readonly intent: (ref: IntentRef) => Intent;
}

/** One server, with the browsers and the calls that use it. */
export class Shop {
  readonly app: ScriptedRegisterApp;
  /** Every request a page made to another origin, by method and origin. */
  readonly outside: string[] = [];
  readonly #browser: Browser;
  readonly #contextOptions: BrowserContextOptions;
  readonly #contexts: BrowserContext[] = [];
  readonly #checkouts: Checkout[] = [];
  readonly #callers: MockRelayCaller[] = [];
  readonly #calls: PhoneCall[] = [];
  readonly #answers = new Map<string, ScriptedAnswer>();
  /** What was asked of the model with no script for it, or with no single item it names. */
  readonly #unanswered: string[] = [];

  constructor(app: ScriptedRegisterApp, browser: Browser, contextOptions: BrowserContextOptions) {
    this.app = app;
    this.#browser = browser;
    this.#contextOptions = contextOptions;
    const { intents } = app;
    const propose = intents.propose.bind(intents);
    // Candidate references are made for each question, so an answer is written from its context and
    // queued just before the provider takes it, which it does inside the same call. The provider
    // still validates the answer as it would a model's.
    intents.propose = (context, signal) => {
      const answer = this.#answers.get(context.utterance);
      const named = context.candidates.filter(({ label }) =>
        label.toLowerCase().startsWith(`${answer?.item ?? ''} `),
      );
      const [only] = named;
      if (answer === undefined || only === undefined || named.length > 1) {
        const labels = context.candidates.map(({ label }) => label).join(', ');
        this.#unanswered.push(`"${context.utterance}", with the candidates: ${labels}`);
        intents.script(context.utterance, { kind: 'failure', failure: 'unavailable' });
      } else {
        intents.script(context.utterance, { kind: 'intent', intent: answer.intent(only.ref) });
      }
      return propose(context, signal);
    };
  }

  /** Scripts the model's answer to these exact words of any caller. */
  whenAsked(utterance: string, answer: ScriptedAnswer): void {
    this.#answers.set(utterance, answer);
  }

  /** Lets a context reach this server alone, and records everything else its pages ask for. */
  async guard(context: BrowserContext): Promise<void> {
    const allowed = new URL(this.app.origin).origin;
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === 'data:' || url.protocol === 'blob:' || url.origin === allowed) {
        await route.continue();
        return;
      }
      // Only the origin is recorded: a full address could carry a query string.
      this.outside.push(`${route.request().method()} ${url.origin}`);
      await route.abort('blockedbyclient');
    });
    context.on('page', (page) => {
      page.on('websocket', (socket) => {
        const url = new URL(socket.url());
        const origin = `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`;
        if (origin !== allowed) this.outside.push(`WEBSOCKET ${origin}`);
      });
    });
  }

  /** A cashier opens the register in a browser context of its own and loads the sample bill. */
  async openCheckout(): Promise<Checkout> {
    const context = await this.#browser.newContext({
      ...this.#contextOptions,
      baseURL: this.app.origin,
    });
    this.#contexts.push(context);
    await this.guard(context);
    await context.addInitScript(trackPageSockets);
    const reg = new RegisterPage(context, await context.newPage());
    const lane = await reg.startLane('sample');
    const checkout: Checkout = { reg, lane };
    this.#checkouts.push(checkout);
    return checkout;
  }

  /** A call from this number, connected; the welcome is the first thing it has heard. */
  async dial(number: string): Promise<PhoneCall> {
    const index = this.#callers.length;
    const caller = createMockRelayCaller({
      target: this.app.origin,
      publicBaseUrl: PUBLIC_BASE_URL,
      accountSid: ACCOUNT_SID,
      signingSecret: SIGNING_SECRET,
      callSid: 'CA' + index.toString(16).repeat(32),
    });
    this.#callers.push(caller);
    await caller.dial({ fields: { From: number, Caller: number } });
    const relay = await caller.connect();
    await relay.sync();
    const tracker = this.app.trackers()[index];
    if (tracker === undefined) throw new Error('The connected call has no playback tracker.');
    const connected = this.app.capture
      .records()
      .filter(({ msg }) => msg === 'relay call connected')
      .at(index);
    if (typeof connected?.call !== 'string') throw new Error('The log does not name the call.');
    const call = new PhoneCall(this, relay, tracker, connected.call);
    this.#calls.push(call);
    await this.settle();
    return call;
  }

  /** The lane's bill as the register's services hold it. */
  bill(lane: LaneLabel): Basket {
    const current = this.app.services.store.current(lane);
    if (current === null) throw new Error('The lane is not open.');
    return current.basket;
  }

  /**
   * Resolves once the server has read every frame the pages and the calls sent before this, the
   * timers due now have run, and the calls have received everything said in answer.
   */
  async settle(): Promise<void> {
    await this.#heartbeats();
    for (let round = 0; round < 2; round += 1) {
      for (const { call } of this.#calls) await call.sync();
      await this.app.scheduler.advanceByAsync(0);
    }
    for (const { call } of this.#calls) await call.sync();
  }

  /**
   * Moves the server's clock on by `ms`, in steps of at most one heartbeat interval with a heartbeat
   * of every open page before each, and settles.
   */
  async pass(ms: number): Promise<void> {
    const { heartbeatMs } = this.app.config.timing;
    for (let left = ms; left > 0; left -= heartbeatMs) {
      await this.#heartbeats();
      await this.app.scheduler.advanceByAsync(Math.min(left, heartbeatMs));
    }
    await this.settle();
  }

  /**
   * Runs the timers due now on every turn of the event loop until `done`, as a running clock does,
   * without moving the time. What the server says in answer to a frame is then sent before it can
   * read a later frame, whatever pace the browser keeps.
   */
  async runUntil(done: () => boolean, awaited: string): Promise<void> {
    const giveUpAt = performance.now() + FRAME_WAIT_MS;
    while (!done()) {
      if (performance.now() > giveUpAt) throw new Error(`Gave up waiting for ${awaited}.`);
      await this.app.scheduler.advanceByAsync(0);
      await nextTurn();
    }
  }

  /** Moves the server's clock on to this time of its own. */
  async passUntil(time: number): Promise<void> {
    await this.pass(Math.max(0, time - this.app.scheduler.now()));
  }

  /**
   * A heartbeat of every open page, on the page's own socket, answered by the server: what
   * `RegisterPage.sync` does, looking for the answer more often, since a test takes many.
   */
  async #heartbeats(): Promise<void> {
    await Promise.all(
      this.#checkouts.map(async ({ reg }) => {
        const since = reg.frames.mark();
        const actionId = await reg.send({ type: 'Heartbeat' });
        await expect
          .poll(() => reg.frames.acksOf(actionId, since).length, {
            intervals: [5],
            timeout: FRAME_WAIT_MS,
            message: 'waiting for the answer to a heartbeat',
          })
          .toBe(1);
      }),
    );
  }

  /** Every question that reached the model had a scripted answer. */
  expectEverythingScripted(): void {
    expect(this.#unanswered, 'questions to the model without a usable script').toEqual([]);
  }

  /** What holds at the end of a test that passed. */
  expectNothingMissed(): void {
    for (const call of this.#calls) {
      expect(call.heard(), 'lines of a call that no check observed').toEqual([]);
      expect(call.read(), 'lines read of the bill that no check observed').toEqual([]);
      call.expectNoReadingInAQuestion();
    }
    const failures = this.app.capture.records().filter(({ level }) => Number(level) >= 50);
    expect(failures, 'errors in the server log').toEqual([]);
  }

  async close(): Promise<void> {
    for (const caller of this.#callers) caller.close();
    for (const context of this.#contexts) await context.close();
    await this.app.close();
  }
}

interface StaffedFixtures {
  /** The test's own server, with no browser and no call on it yet. */
  readonly shop: Shop;
}

/**
 * The `test` of the staffed tests: tests/support/browser.ts's own, with a server per test in place
 * of its app per worker. Its outside-request guard covers the default context and every register a
 * test opens, against the test's own server.
 */
export const test = base.extend<StaffedFixtures>({
  shop: async (
    { browser, viewport, userAgent, deviceScaleFactor, isMobile, hasTouch },
    use,
    testInfo,
  ) => {
    const app = await createScriptedVoiceApp({
      env: ENV,
      register: { webRoot: defaultWebRoot() },
    });
    const shop = new Shop(app, browser, {
      viewport,
      userAgent,
      deviceScaleFactor,
      isMobile,
      hasTouch,
    });
    try {
      if (!app.webServed) {
        throw new Error(
          'The built web page was not found, so the browser tests cannot run. ' +
            'Run "npm run build" first, then run them again.',
        );
      }
      await use(shop);
      shop.expectEverythingScripted();
      if (testInfo.status === testInfo.expectedStatus) shop.expectNothingMissed();
    } finally {
      await shop.close();
    }
  },

  baseURL: async ({ shop }, use) => {
    await use(shop.app.origin);
  },

  // Automatic, as the fixture it replaces is.
  outsideRequestGuard: async ({ context, shop }, use) => {
    await shop.guard(context);
    await use(undefined);
    expect(shop.outside, 'a page made requests outside the server under test').toEqual([]);
  },
});
