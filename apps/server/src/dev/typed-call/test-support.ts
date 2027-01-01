/*
 * Helpers for the typed call's tests: the real app listening on this computer, with a clock that
 * only a test moves and a seeded random source; a terminal that speaks the contract over a real
 * socket; and a register lane with a code on it. What the calls say is written out here and not
 * imported, so that a changed line is seen. Nothing here is used by production code.
 */
import {
  CallHandleSchema,
  RequestIdSchema,
  type CallHandle,
  type LaneLabel,
  type RequestId,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';
import WebSocket, { type ClientOptions } from 'ws';

import { linesOfTheReading } from '../../voice/dialog/reading/in-log/test-support.js';
import {
  SPEECH_PER_WORD_MS,
  WORDS_HANDED_OVER_MS,
  countSpokenWords,
} from '../../voice/session/call/certainly-after.js';
import { DTMF_KEYS, type DtmfKey } from '../../voice/twilio/types.js';
import {
  act,
  advance,
  cardsIn,
  closeApps,
  laneWithSample,
  scopeOf,
  startApp,
  type WatchedLane,
  type World,
} from '../inject/test-support.js';
import {
  TYPED_CALL_PATH,
  frameOf,
  readServerMessage,
  type ServerMessage,
  type TerminalMessage,
} from './protocol.js';

/** The guard window after a readback was shown, in milliseconds: the configured default. */
export const GUARD_MS = 300;
/**
 * So long after the 1 that started a solo demo its simulated cashier has scanned every item, and the
 * call has read each of them and the total, when nothing is typed and no terminal reports its lines:
 * the call then goes by the time they take.
 */
export const SCANNED_BY_MS = 120_000;
/** So long after the link a call has read the whole sample bill, when no terminal reports its lines. */
export const BILL_READ_MS = 90_000;

/*
 * What the calls say
 */

export const WORDS = Object.freeze({
  welcome:
    'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
    'Please do not say personal or payment details on this call. ' +
    'To try the demo, say demo. If you have a code from the cashier, say code.',
  codePrompt: 'Please say the six-digit code from the cashier.',
  waiting: 'Waiting for the cashier to accept.',
  connected: 'Connected.',
  sayAgain: 'I did not catch that. Please say it again.',
  coffeeReadback:
    'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.',
  tooEarly: 'That key came too early, so it did not count. Nothing was sent.',
  sending: 'Sending your request.',
  onScreen: 'Your request is on the cashier’s screen.',
  nowOnePacket: 'Your bill now shows one packet. Your current total is nine hundred rupees.',
  soloStarted: 'This is a solo demo, and the cashier is simulated.',
  received: 'The simulated cashier received your request and is checking it.',
});

const TOTAL_READ =
  'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';

/** What a call reads of the sample bill by itself once it is linked, line by line. */
export const BILL_READ: readonly string[] = [
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
  'Tea, one box, one hundred sixty rupees.',
  TOTAL_READ,
  'You can ask me anything about it, or say only totals, or stop reading.',
];

/** What a solo demo reads by itself while nothing is typed: each item as it is scanned, and the total. */
export const DEMO_READ: readonly string[] = [
  'Nothing is scanned yet. I will read each item as it is scanned.',
  'Instant coffee, two hundred grams, two hundred forty rupees.',
  'Rice, five kilos, four hundred rupees.',
  'Instant coffee again. Two packets now, four hundred eighty rupees.',
  'Bread, four hundred grams, one hundred rupees.',
  'Tea, two hundred fifty grams, one hundred sixty rupees.',
  TOTAL_READ,
  'You can ask me anything about it, or say only totals, or stop reading.',
];

/** A question the built-in rules of the development provider answer, and a request they read. */
export const ASK_COFFEES = 'how many instant coffees';
export const ASK_ONE_COFFEE = 'make the instant coffee one';

export function laneReadback(lane: string): string {
  return `That is ${lane} at Hear My Cart Demo Store. Shall I connect you?`;
}

/*
 * The app and its terminals
 */

const terminals = new Set<Terminal>();
const worlds = new Set<LiveWorld>();

/**
 * Ends every call still open and closes every app. A test file calls this after each test. By the log
 * it fails when a call sent a line of the reading of its bill between a question and its yes.
 */
export async function closeAll(): Promise<void> {
  for (const terminal of terminals) terminal.drop();
  terminals.clear();
  const ended = [...worlds];
  worlds.clear();
  await closeApps();
  for (const world of ended) {
    for (const call of handlesOf(world)) linesOfTheReading(world.capture.records(), call);
  }
}

export interface LiveWorld extends World {
  readonly port: number;
}

/** The real app in local mode, listening on this computer on a port of its own. */
export async function startListening(...given: Parameters<typeof startApp>): Promise<LiveWorld> {
  const world = await startApp(...given);
  await world.app.listen({ host: '127.0.0.1', port: 0 });
  const address = world.app.fastify.server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a port');
  const listening: LiveWorld = { ...world, port: address.port };
  worlds.add(listening);
  return listening;
}

export interface Terminal {
  /** Every message the server sent, in order, read by the contract. */
  readonly messages: readonly ServerMessage[];
  /** Every line shown so far. */
  lines(): readonly { readonly line: number; readonly text: string }[];
  /** The words of the lines that came since this was last asked. */
  fresh(): string[];
  /** The number of the latest line with these words. */
  numberOf(text: string): number;
  send(message: TerminalMessage): void;
  say(text: string): void;
  press(keys: string): void;
  shown(line: number): void;
  sendRaw(frame: string | Buffer): void;
  /** Hangs up, as the terminal does. */
  hangUp(): void;
  /** Drops the connection with no goodbye. */
  drop(): void;
  readonly closed: Promise<{ readonly code: number; readonly reason: string }>;
  isOpen(): boolean;
  /** Resolves once the server has read every frame sent so far and its answers have arrived. */
  sync(): Promise<void>;
}

function isKey(character: string): character is DtmfKey {
  return (DTMF_KEYS as readonly string[]).includes(character);
}

export function keysOf(text: string): DtmfKey[] {
  return [...text].map((character) => {
    if (!isKey(character)) throw new Error('expected a key of the keypad');
    return character;
  });
}

export interface DialOptions {
  readonly host?: string;
  readonly port?: number;
  readonly client?: ClientOptions;
}

/** A refused dial, with the status of the answer. */
export class DialRefused extends Error {
  readonly status: number | undefined;

  constructor(status: number | undefined) {
    super(`The dial was refused with status ${String(status)}.`);
    this.status = status;
  }
}

/** Opens a typed call as the terminal does: compression off and no header of its own. */
export function dial(world: LiveWorld, options: DialOptions = {}): Promise<Terminal> {
  const { host = '127.0.0.1', port = world.port, client = {} } = options;
  const socket = new WebSocket(`ws://${host}:${String(port)}${TYPED_CALL_PATH}`, {
    perMessageDeflate: false,
    ...client,
  });
  const messages: ServerMessage[] = [];
  let taken = 0;
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once('close', (code, reason) => {
      resolve({ code, reason: reason.toString('utf8') });
    });
  });
  socket.on('message', (data, isBinary) => {
    const message =
      isBinary || !Buffer.isBuffer(data) ? null : readServerMessage(data.toString('utf8'));
    if (message === null) throw new Error('the server sent a frame the contract does not have');
    messages.push(message);
  });
  const lines = (): { line: number; text: string }[] =>
    messages.flatMap((message) =>
      message.type === 'line' ? [{ line: message.line, text: message.text }] : [],
    );
  const terminal: Terminal = {
    messages,
    lines,
    fresh() {
      const all = lines().map(({ text }) => text);
      const fresh = all.slice(taken);
      taken = all.length;
      return fresh;
    },
    numberOf(text) {
      const found = lines().findLast((line) => line.text === text);
      if (found === undefined) throw new Error(`the call did not say: ${text}`);
      return found.line;
    },
    send(message) {
      socket.send(frameOf(message));
    },
    say(text) {
      terminal.send({ type: 'speech', text });
    },
    press(keys) {
      terminal.send({ type: 'keys', keys: keysOf(keys) });
    },
    shown(line) {
      terminal.send({ type: 'shown', line });
    },
    sendRaw(frame) {
      socket.send(frame);
    },
    hangUp() {
      socket.close(1000);
    },
    drop() {
      socket.terminate();
    },
    closed,
    isOpen: () => socket.readyState === WebSocket.OPEN,
    async sync() {
      if (socket.readyState !== WebSocket.OPEN) return;
      const answered = new Promise<void>((resolve) => {
        socket.once('pong', () => {
          resolve();
        });
      });
      socket.ping();
      await Promise.race([answered, closed]);
    },
  };
  return new Promise((resolve, reject) => {
    let status: number | undefined;
    socket.once('open', () => {
      terminals.add(terminal);
      resolve(terminal);
    });
    socket.once('unexpected-response', (_request, response) => {
      status = response.statusCode;
      response.resume();
      socket.terminate();
    });
    socket.on('error', () => {
      reject(new DialRefused(status));
    });
  });
}

/** Lets the server read what was sent and finish what is due now, with no time passing. */
export async function settle(world: World, ...calls: readonly Terminal[]): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await Promise.all(calls.map((call) => call.sync()));
    await advance(world, 0);
  }
  await Promise.all(calls.map((call) => call.sync()));
}

/** Moves the clock on, then settles. */
export async function pass(world: World, ms: number, ...calls: readonly Terminal[]): Promise<void> {
  await settle(world, ...calls);
  await advance(world, ms);
  await settle(world, ...calls);
}

/** How long a person here takes to type this sentence, in milliseconds. */
const typingMs = (text: string): number => SPEECH_PER_WORD_MS * countSpokenWords(text);
/** How much time passes in `types` for this sentence, in milliseconds. */
export const sentenceMs = (text: string): number => WORDS_HANDED_OVER_MS + typingMs(text);

/**
 * A person types a sentence, as at a real keyboard: after a while the terminal tells that a sentence
 * was begun, the time it takes to type it passes, and the sentence comes after it. The first words
 * after a link, and a yes to a question, must come so: the call uses only those that it can tell
 * began after it, and those typed sooner can be from before it. `say` sends the sentence alone, with
 * no time passing.
 */
export async function types(world: World, terminal: Terminal, text: string): Promise<void> {
  await pass(world, WORDS_HANDED_OVER_MS, terminal);
  terminal.send({ type: 'typing' });
  await pass(world, typingMs(text), terminal);
  terminal.say(text);
}

/** Resolves once the app has written a line with this message, which a lost socket does late. */
export async function logged(world: World, message: string, count = 1): Promise<void> {
  await expect
    .poll(() => world.capture.records().filter((record) => record['msg'] === message).length)
    .toBeGreaterThanOrEqual(count);
}

/** The records of the log with this message. */
export function recordsOf(world: World, message: string): Record<string, unknown>[] {
  return world.capture.records().filter((record) => record['msg'] === message);
}

/** The handles of the typed calls so far, in the order they connected, read from the log. */
export function handlesOf(world: World): CallHandle[] {
  return recordsOf(world, 'typed call connected').map((record) =>
    CallHandleSchema.parse(record['call']),
  );
}

/*
 * Lanes
 */

/** Asks for a code on the lane and returns it. */
export async function issueCode(world: World, lane: LaneLabel): Promise<string> {
  const { generation } = scopeOf(world, lane);
  expect(await act(world, lane, { type: 'IssueCode', generation })).toEqual({ outcome: 'applied' });
  const code = world.services.pairing.laneView(lane)?.state.code ?? null;
  if (code === null) throw new Error('expected a code on the lane');
  return code;
}

/** The cashier accepts the call that waits for the lane. */
export async function acceptCall(world: World, lane: LaneLabel): Promise<void> {
  const { generation } = scopeOf(world, lane);
  const offer = world.services.pairing.laneView(lane)?.offer;
  if (offer === undefined || offer === null) throw new Error('expected a call to accept');
  expect(
    await act(world, lane, { type: 'AcceptPair', generation, offerId: offer.offerId }),
  ).toEqual({ outcome: 'applied' });
}

/** The request whose new card came to the lane, when exactly one did. */
export function newRequestOn(lane: WatchedLane): RequestId {
  const cards = cardsIn(lane.messages).filter(({ delivery }) => delivery === 'new');
  expect(cards).toHaveLength(1);
  return RequestIdSchema.parse(cards[0]?.card.requestId);
}

/** Whether a call is linked to the lane now. */
export function isLinked(world: World, lane: LaneLabel): boolean {
  return world.services.pairing.laneView(lane)?.state.status === 'linked';
}

/**
 * A call linked to a lane that has the sample bill, with everything said so far taken: the call has
 * read the whole bill by itself.
 */
export async function linkedCall(
  world: LiveWorld,
  name: string,
): Promise<{ readonly terminal: Terminal; readonly lane: WatchedLane; readonly code: string }> {
  const lane = await laneWithSample(world, name);
  const code = await issueCode(world, lane.label);
  const terminal = await dial(world);
  await settle(world, terminal);
  terminal.press('2');
  await settle(world, terminal);
  terminal.press(code);
  await settle(world, terminal);
  terminal.press('1');
  await settle(world, terminal);
  await acceptCall(world, lane.label);
  await settle(world, terminal);
  expect(isLinked(world, lane.label)).toBe(true);
  await pass(world, BILL_READ_MS, terminal);
  expect(terminal.fresh()).toEqual([
    WORDS.welcome,
    WORDS.codePrompt,
    laneReadback(name),
    WORDS.waiting,
    WORDS.connected,
    ...BILL_READ,
  ]);
  return { terminal, lane, code };
}
