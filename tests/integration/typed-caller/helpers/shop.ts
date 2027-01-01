import { CallHandleSchema, type CallHandle } from '@hear-my-cart/contracts';
import { registerServicesOf } from '@hear-my-cart/server/register';
import type { RegisterServices } from '@hear-my-cart/server/services';
import { expect, onTestFinished } from 'vitest';
import type { WebSocket } from 'ws';

import {
  startTerminal,
  type RunningTerminal,
} from '../../../../apps/server/src/dev/caller/real-server/test-support.js';
import {
  TYPING_MS,
  isSentence,
  keyboard,
} from '../../../../apps/server/src/dev/caller/test-support.js';
import { linesOfTheReading } from '../../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import { createTestApp, type TestApp } from '../../../support/harness.js';
import { waitToSpeakMs } from '../../../support/mock-relay-caller/index.js';
import { DEMO_READ } from '../../solo/helpers/words.js';
import { Cashier, type RegisterHost } from '../../staffed/helpers/cashier.js';
import { Pump } from '../../staffed/helpers/pump.js';
import {
  CODE_PROMPT,
  CONNECTED,
  SAMPLE_READ,
  WAITING_FOR_CASHIER,
  WELCOME,
  laneReadback,
} from '../../staffed/helpers/words.js';
import { expectCleanLog } from '../../voice/voice-call.js';
import { sentencesInLog } from './log.js';
import { LABEL, SOLO_STARTED, agent, pressed, said } from './screen-words.js';

/*
 * One shop: the real server with its default settings, cashiers on the real register socket, and
 * people who type their call into the terminal's own program, which dials the server over a real
 * socket. Nothing is scripted: the built-in mock provider reads the sentences, and a line counts as
 * finished only when the terminal has shown it to its end and said so.
 *
 * There is one fake clock. It moves only here, from one timer to the next, and stands still until
 * every socket has been read to its end, so nothing depends on how fast the computer is.
 */

/** The answer to a cashier's command that took effect. */
export const APPLIED = Object.freeze({ outcome: 'applied' });
/** The total of the sample bill, in paise. */
export const SAMPLE_TOTAL = 114_000;
/** The guard window after a readback, in milliseconds: the default of docs/FEATURES.md, 7.5. */
export const GUARD_MS = 300;

/** So long after a moment a person begins to type these words, so that they come late enough to count. */
export const waitToTypeMs = (words: string): number => waitToSpeakMs(words, TYPING_MS);

/** A settle that has not come to rest after this many rounds is a loop. */
const MOST_ROUNDS = 100;
/** The real-time limit of a wait that lets the clock run. */
const DEADLINE_MS = 4_000;

/** What the server logs once for the end of a typed call: the last two also for a phone call. */
const ENDS = ['typed call ended', 'the call session ended', 'call torn down'];

/** The last sentence of the line that opens the bill: of the link to a lane, and of a demo. */
const OPENS_A_BILL: ReadonlySet<string> = new Set([
  ...agent(CONNECTED).slice(-1),
  ...agent(SOLO_STARTED).slice(-1),
]);

type Input = 'keyboard' | 'pipe';

/** Starts a server for this test. When the test is over, the shop is checked and closed. */
export async function openShop(): Promise<Shop> {
  const shop = new Shop(await createTestApp());
  onTestFinished(async ({ task }) => {
    try {
      if (task.result?.state !== 'fail') await shop.check();
    } finally {
      await shop.close();
    }
  });
  return shop;
}

export class Shop implements RegisterHost {
  readonly server: TestApp;
  readonly services: RegisterServices;
  readonly registerOrigin: string;
  readonly #pump: Pump;
  readonly #cashiers: Cashier[] = [];
  readonly #people: Person[] = [];
  #nextBeatAt: number;

  constructor(server: TestApp) {
    this.server = server;
    this.services = registerServicesOf(server.app.fastify);
    this.registerOrigin = server.origin;
    this.#pump = new Pump(server.scheduler);
    this.#nextBeatAt = this.now() + server.config.timing.heartbeatMs;
  }

  /** The server's time and the terminals', in epoch milliseconds. */
  now(): number {
    return this.server.scheduler.now();
  }

  cashiers(): readonly Cashier[] {
    return this.#cashiers;
  }

  /** A cashier opens a lane as the page does, and loads the sample. */
  async openLane(): Promise<Cashier> {
    const cashier = await Cashier.open(this);
    this.#cashiers.push(cashier);
    expect(await cashier.loadSample()).toEqual(APPLIED);
    expect(cashier.bill()).toMatchObject({ totalPaise: SAMPLE_TOTAL, state: 'SCANNING' });
    return cashier;
  }

  /** A person starts the typed caller, and the whole welcome is on their screen. */
  async dial(input: Input = 'keyboard'): Promise<Person> {
    const before = new Set(this.#sockets());
    const typing = keyboard();
    const terminal = await startTerminal(this.server, {
      lines: typing.lines,
      onTyping: typing.onTyping,
      atKeyboard: input === 'keyboard',
    });
    const [socket] = this.#sockets().filter((open) => !before.has(open));
    const connected = this.records('typed call connected').at(-1);
    if (socket === undefined || connected === undefined) throw new Error('The dial failed.');
    const call = CallHandleSchema.parse(connected['call']);
    const person = new Person(this, { input, typing }, terminal, call, socket);
    this.#people.push(person);
    await person.sees(...agent(WELCOME));
    return person;
  }

  /** The records of the server's log with this message. */
  records(message: string): Record<string, unknown>[] {
    return this.server.capture.records().filter((record) => record['msg'] === message);
  }

  #sockets(): WebSocket[] {
    return [...this.server.app.fastify.websocketServer.clients];
  }

  /* Time */

  /** Waits without moving the time, and fails by name at a deadline. */
  waitFor(done: () => boolean, awaited: string): Promise<void> {
    return this.#pump.waitFor(done, awaited);
  }

  /**
   * Resolves once everything sent so far was read and answered on every socket. The time does not
   * move. A register reports each new card here as shown, as the page does once it has painted it.
   */
  async settle(): Promise<void> {
    let before = '';
    for (let round = 0; round < MOST_ROUNDS; round += 1) {
      for (const cashier of this.#cashiers) await cashier.sync();
      await this.#pump.turn();
      for (const person of this.#people) await person.terminal.settle();
      const activity = this.#activity();
      if (activity === before) {
        const receipts = this.#cashiers.map((cashier) => cashier.flushReceipts());
        if (receipts.every((sent) => sent === 0)) return;
      }
      before = activity;
    }
    throw new Error('The shop does not settle.');
  }

  #activity(): string {
    return [
      this.server.capture.lines.length,
      ...this.#cashiers.map((cashier) => cashier.received().length),
      ...this.#people.map(({ terminal }) => terminal.out.text().length),
    ].join();
  }

  /** Moves to the next timer, at most to this time. Every cashier keeps sending heartbeats. */
  async #step(latest = Number.POSITIVE_INFINITY): Promise<void> {
    const beatAt = this.#cashiers.length > 0 ? this.#nextBeatAt : latest;
    const next = Math.min(this.server.scheduler.nextDeadline() ?? latest, beatAt, latest);
    if (!Number.isFinite(next)) throw new Error('No timer is left, so nothing more can happen.');
    await this.#pump.advance(Math.max(0, next - this.now()));
    if (this.now() >= this.#nextBeatAt) {
      this.#nextBeatAt = this.now() + this.server.config.timing.heartbeatMs;
      for (const cashier of this.#cashiers) await cashier.beat();
    }
    await this.settle();
  }

  /** Lets exactly this much time pass. */
  async pass(ms: number): Promise<void> {
    await this.settle();
    const end = this.now() + ms;
    while (this.now() < end) await this.#step(end);
  }

  /** Lets time pass, from one timer to the next, until this holds. */
  async until(holds: () => boolean, awaited: string): Promise<void> {
    const giveUpAt = performance.now() + DEADLINE_MS;
    await this.settle();
    while (!holds()) {
      if (performance.now() > giveUpAt) {
        const screens = this.#people.map(({ terminal }) => terminal.spoken().join('\n'));
        throw new Error(`Gave up waiting for ${awaited}. Printed:\n${screens.join('\n---\n')}`);
      }
      await this.#step();
    }
  }

  /* The end */

  /** Stops the server, as Ctrl-C in its own terminal does. No time passes. */
  async stopServer(): Promise<void> {
    await this.server.close();
    for (const cashier of this.#cashiers) {
      await this.waitFor(() => cashier.closed !== null, 'the register sockets to close');
    }
    await this.settle();
  }

  /** What holds at the end of every test. */
  async check(): Promise<void> {
    await this.settle();
    for (const person of this.#people) {
      person.check();
      // It fails when a line of the reading was sent between a question and its yes.
      linesOfTheReading(this.server.capture.records(), person.call);
    }
    for (const cashier of this.#cashiers) {
      expect([...cashier.violations(), ...cashier.lapses()]).toEqual([]);
      const held = this.services.store.current(cashier.lane)?.basket;
      if (cashier.connected && held !== undefined) expect(cashier.bill()).toEqual(held);
    }
    const codes = this.#cashiers
      .flatMap((cashier) => cashier.framesOf('PairingState'))
      .flatMap(({ code }) => (code === null ? [] : [code]));
    const typed = this.#people.flatMap((person) => person.typed());
    const sentences = typed.filter((line) => !line.startsWith('/'));
    const typedCodes = typed.filter((line) => /^\/\d{6}$/.test(line)).map((line) => line.slice(1));
    expectCleanLog(this.server.capture, [...codes, ...typedCodes, ...sentences]);
    expect(sentencesInLog(this.server.capture, sentences), 'typed, and in the log').toEqual([]);
    expect(this.server.capture.records().filter(({ level }) => Number(level) >= 50)).toEqual([]);
  }

  async close(): Promise<void> {
    for (const person of this.#people) person.cutOff();
    for (const cashier of this.#cashiers) cashier.terminate();
    await this.server.close();
  }
}

/** Someone at a terminal, who types a call. */
export class Person {
  readonly terminal: RunningTerminal;
  /** The server's name of the call. */
  readonly call: CallHandle;
  readonly #shop: Shop;
  readonly #input: Input;
  readonly #typing: ReturnType<typeof keyboard>;
  readonly #socket: WebSocket;
  readonly #typed: string[] = [];
  #taken = 0;
  /** When the line that opened the bill was seen, until a sentence is typed on it. */
  #billAt = Number.NEGATIVE_INFINITY;

  constructor(
    shop: Shop,
    { input, typing }: { readonly input: Input; readonly typing: ReturnType<typeof keyboard> },
    terminal: RunningTerminal,
    call: CallHandle,
    socket: WebSocket,
  ) {
    this.#shop = shop;
    this.#input = input;
    this.#typing = typing;
    this.terminal = terminal;
    this.call = call;
    this.#socket = socket;
  }

  /** Every line this person typed. */
  typed(): readonly string[] {
    return this.#typed;
  }

  /** What was printed and not yet given to the test. */
  unread(): string[] {
    return this.terminal.spoken().slice(this.#taken);
  }

  /**
   * Types a line and Enter, and the server has read it. At a keyboard a sentence takes the time to
   * type it, from its first character on. For a line of keys or a command, and for any line of a
   * pipe, no time passes. The first sentence on a bill is typed so late after the line that opened it
   * that the call can tell that it was begun on it: the call uses it only then.
   */
  async types(line: string): Promise<void> {
    this.#typed.push(line);
    if (this.#input === 'keyboard' && isSentence(line)) {
      const until = this.#billAt + waitToTypeMs(line);
      this.#billAt = Number.NEGATIVE_INFINITY;
      if (until > this.#shop.now()) await this.#shop.pass(until - this.#shop.now());
      this.#typing.begin();
      await this.#shop.pass(TYPING_MS);
    }
    this.#typing.type(line);
    await this.#shop.settle();
  }

  /** Lets the call go on until this many lines more are printed. They must be exactly these. */
  async sees(...lines: readonly string[]): Promise<void> {
    await this.#shop.until(
      () => this.unread().length >= lines.length,
      `"${lines.at(-1) ?? 'nothing'}"`,
    );
    const seen = this.unread();
    this.#taken += seen.length;
    expect(seen).toEqual(lines);
    if (seen.some((line) => OPENS_A_BILL.has(line))) this.#billAt = this.#shop.now();
  }

  /** This much time passes, nothing is printed, and no line has come that is still to be. */
  async seesNothingFor(ms: number): Promise<void> {
    await this.#shop.pass(ms);
    await this.sees();
    this.#expectNoLineOnItsWay();
  }

  /**
   * The terminal prints a sentence at the end of the time it takes to read it, on a timer of its
   * own. With no timer it has no line that is still to be printed.
   */
  #expectNoLineOnItsWay(): void {
    expect(this.terminal.timers(), 'a line has come and is still to be printed').toBe(0);
  }

  /** Types keys after the agent has finished, and sees them and then exactly these agent lines. */
  async presses(keys: string, ...lines: readonly string[]): Promise<void> {
    await this.types(`/${keys}`);
    await this.sees(pressed(keys), ...agent(...lines));
  }

  /** Types a sentence, and sees it and then exactly these agent lines. */
  async says(words: string, ...lines: readonly string[]): Promise<void> {
    await this.types(words);
    await this.sees(said(words), ...agent(...lines));
  }

  /** Types a sentence, and sees it and then one line of the agent, which asks something back. */
  async isAskedBack(words: string): Promise<void> {
    await this.types(words);
    await this.#shop.until(() => this.unread().length >= 2, 'a question back');
    const [echo, question = '', ...more] = this.unread();
    this.#taken += this.unread().length;
    expect(echo).toBe(said(words));
    expect(question, 'the call asks something').toMatch(/^\[mock call\] Agent: .*\?$/);
    expect(more).toEqual([]);
  }

  /** The input ends, as with Ctrl-D. */
  endInput(): void {
    this.#typing.end();
  }

  /** The connection is cut, with no goodbye from either side. */
  cutOff(): void {
    this.#socket.terminate();
  }

  /**
   * The call is over by now: the program returns with no time passing, with the exit code 0, nothing
   * on standard error and no timer left, and the server has ended the call once.
   */
  async isOver(): Promise<void> {
    await this.#shop.waitFor(() => this.terminal.code() !== null, 'the typed caller to return');
    const ends = () =>
      ENDS.map(
        (message) => this.#shop.records(message).filter(({ call }) => call === this.call).length,
      );
    await this.#shop.waitFor(() => !ends().includes(0), 'the server to end the call');
    await this.#shop.settle();
    expect(this.terminal.code()).toBe(0);
    expect(this.terminal.err.text()).toBe('');
    expect(this.terminal.timers()).toBe(0);
    expect(ends(), ENDS.join(', ')).toEqual(ENDS.map(() => 1));
    expect(this.#shop.services.pairing.linkOf(this.call)).toBeNull();
  }

  /** Every line was seen by the test, is labelled as a mock, and claims no payment. */
  check(): void {
    expect(this.unread(), 'lines that no check saw').toEqual([]);
    this.#expectNoLineOnItsWay();
    for (const line of this.terminal.out.lines()) {
      expect(line.startsWith(LABEL), line).toBe(true);
      expect(line).not.toMatch(/\bpaid\b|\bpayment verified\b/i);
    }
  }
}

/**
 * Links a person at the welcome to a lane: 2, a new code, 1, and the cashier's Accept. The call then
 * reads the whole bill by itself, and the total: the sample, unless the test says what is on it.
 */
export async function pair(
  shop: Shop,
  cashier: Cashier,
  person: Person,
  bill: readonly string[] = SAMPLE_READ,
): Promise<void> {
  expect(await cashier.issueCode()).toEqual(APPLIED);
  await person.presses('2', CODE_PROMPT);
  await person.presses(cashier.code(), laneReadback(cashier.lane));
  await person.presses('1', WAITING_FOR_CASHIER);
  expect(cashier.pairing()?.status).toBe('confirmed');
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  await person.sees(...agent(CONNECTED));
  expect(cashier.pairing()?.status).toBe('linked');
  expect(shop.services.pairing.linkOf(person.call)).toMatchObject({ lane: cashier.lane });
  await person.sees(...agent(...bill));
}

/**
 * The demo of this person began just now and its first line was shown to its end. Nothing is typed
 * while the simulated cashier scans the items one by one, until the sample is on the bill. The call
 * reads each item by itself as it is scanned, and the total at the end.
 */
export async function untilScanned(person: Person): Promise<void> {
  await person.sees(...agent(...DEMO_READ));
}

/** A person at the welcome who presses 1, and whose bill was then scanned to the end. */
export async function startDemo(person: Person): Promise<void> {
  await person.presses('1', SOLO_STARTED);
  await untilScanned(person);
}

/** A lane with the sample bill, and a person linked to it. */
export async function openParty(shop: Shop): Promise<{ cashier: Cashier; person: Person }> {
  const cashier = await shop.openLane();
  const person = await shop.dial();
  await pair(shop, cashier, person);
  return { cashier, person };
}

/** No lane was ever sent a card, the server holds no request, and every bill is the sample. */
export function expectNothingSent(shop: Shop): void {
  expect(shop.cashiers().length).toBeGreaterThan(0);
  for (const cashier of shop.cashiers()) {
    expect(cashier.framesOf('Card'), `cards sent to ${cashier.lane}`).toEqual([]);
    expect(cashier.framesOf('CardUpdate')).toEqual([]);
    const { id, generation, totalPaise } = cashier.bill();
    expect(shop.services.requests.openRequest({ basketId: id, generation })).toBeNull();
    expect(shop.services.requests.openCards(cashier.lane)).toEqual([]);
    expect(totalPaise).toBe(SAMPLE_TOTAL);
    expect(cashier.writes().map(({ kind }) => kind)).toEqual(['sampleLoaded']);
  }
}
