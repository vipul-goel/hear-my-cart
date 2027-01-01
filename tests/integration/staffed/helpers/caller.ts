import { CallHandleSchema, type CallHandle } from '@hear-my-cart/contracts';
import type { AppConfig } from '@hear-my-cart/server/config';
import type { LineCapture } from '@hear-my-cart/server/logging';
import type { ScriptedPlaybackTracker } from '@hear-my-cart/server/voice/session';

import {
  apartFromTheReading,
  type SaidApart,
} from '../../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import {
  HandshakeRefusedError,
  createMockRelayCaller,
  relayFrame,
  waitToSpeakMs,
  type CloseInfo,
  type ConnectTwiml,
  type HttpAnswer,
  type MockRelayCaller,
  type RelayCall,
} from '../../../support/mock-relay-caller/index.js';
import { LOCAL_VALUES, PUBLIC_BASE_URL } from '../../voice/voice-call.js';
import { CONNECTED } from './words.js';

/*
 * A shopper on the phone: the signed webhook of an incoming call, the signed relay socket, keys and
 * speech, and the lines the call says. A line finishes playing only when the test has the caller
 * hear it out, so nothing is ever confirmed because time happened to pass.
 *
 * A linked call reads its bill by itself, as the bill grows and changes (docs/FEATURES.md, F03). The
 * caller hears those lines as any other, and they take their time to play, but they are given apart
 * from what the call says to the caller, by the log of the call.
 */

/** What a caller needs of the world it dials. `World` provides it. */
export interface PhoneHost {
  readonly origin: string;
  readonly config: AppConfig;
  readonly capture: LineCapture;
  /** The scripted trackers of the calls connected so far; null in an app that has none. */
  trackers(): readonly ScriptedPlaybackTracker[] | null;
  waitFor(done: () => boolean, awaited: string): Promise<void>;
  settle(): Promise<void>;
  /** The server's time, in epoch milliseconds. */
  now(): number;
  pass(ms: number): Promise<void>;
}

/**
 * How a call ends: the relay socket closes, the platform's status callback comes, or both in either
 * order. `dropped` is a lost relay socket whose callback says that the call is still up.
 */
export type HangUp = 'socket' | 'status' | 'socketThenStatus' | 'statusThenSocket' | 'dropped';

/** The relay token and call identifier of a call, to present to another server. */
export interface RelayCredentials {
  readonly twiml: ConnectTwiml;
  readonly callSid: string;
}

/** What came of presenting old relay credentials. */
export interface RelayAttempt {
  /** The status that refused the socket, or null when it opened. */
  readonly refusedStatus: number | null;
  /** How the server closed the socket, or null while it is open. */
  readonly close: CloseInfo | null;
  /** Every line said on it. */
  readonly lines: readonly string[];
}

/** How long a word is taken to play: slowly, unless a test says otherwise. */
const SLOW_WORD_MS = 500;
/**
 * A faster voice, for a call in which a question is heard two or three times: a question lives for
 * 45 seconds from when it was asked, whatever plays in them, and in the slow voice they would be over.
 */
export const BRISK_WORD_MS = 300;

/** How long a line is taken to play: a second to start, and half a second for every word. */
export function playingMs(line: string, wordMs = SLOW_WORD_MS): number {
  return 1_000 + line.trim().split(/\s+/u).length * wordMs;
}

const ENDED_STATUS = { SessionStatus: 'ended', CallStatus: 'completed' } as const;
const DROPPED_STATUS = { SessionStatus: 'failed', CallStatus: 'in-progress' } as const;

/** What the platform reports of a line the caller cut off. */
export const SPOKEN_SO_FAR = 'the part that was heard';

/** The line that starts a demo, and no other, says this. */
const DEMO_STARTED = /\bcashier is simulated\b/i;

/** True for the line that says the call is linked to a lane, and for the one that starts a demo. */
const opensABill = (line: string): boolean => line === CONNECTED || DEMO_STARTED.test(line);

/** One line of a call with its place in the log, and whether the call read it of its bill by itself. */
export interface PlacedLine {
  /** How many lines the log held before the one that records that this was sent. */
  readonly place: number;
  readonly line: string;
  readonly read: boolean;
}

/** What played, or waited to, as the caller did something over it, and how long the log was then. */
export interface Cut {
  readonly place: number;
  readonly lines: readonly string[];
}

/** Looks at everything a call has said so far, and throws when a line of it should not have been. */
export type Watch = (said: readonly PlacedLine[], cuts: readonly Cut[]) => void;

/** One phone call, from the caller's side. */
export class Caller {
  readonly number: string;
  readonly callSid: string;
  /** The handle the app gave the call: the only name of it that a log line may hold. */
  readonly handle: CallHandle;
  /** The one-use relay token of the call, with what else another server would need to see it. */
  readonly credentials: RelayCredentials;
  readonly relayToken: string;
  /**
   * The raw relay socket, for frames no method here sends. Follow it with the world's `settle`; after
   * several frames sent in one go, `await relay.sync()` first, so that the server has read them all
   * before its clock runs. Every send on it throws once it is closed.
   */
  readonly relay: RelayCall;
  /** How long each word of the call's voice plays. A test may set it, for every line heard from then on. */
  wordMs = SLOW_WORD_MS;

  readonly #host: PhoneHost;
  readonly #platform: MockRelayCaller;
  readonly #tracker: ScriptedPlaybackTracker | null;
  readonly #cutOff = new Set<string>();
  readonly #spoken: string[] = [];
  readonly #keys: string[] = [];
  /** The lines of the call so far, what it read of its bill by itself apart from the others. */
  #lines: SaidApart = { said: [], read: [] };
  #observed = 0;
  #observedRead = 0;
  /** How many lines the call had said when the caller last said something. */
  #linesAtSpeech = 0;
  /** When the caller last heard that the call has a bill: the link or the start of a demo, or later. */
  #billAt: number | null = null;
  /** Without a tracker: how many lines have had their time to play. */
  #played = 0;
  #hungUp = false;
  #watch: Watch | null = null;
  readonly #cuts: Cut[] = [];

  private constructor(
    host: PhoneHost,
    platform: MockRelayCaller,
    relay: RelayCall,
    parts: {
      readonly number: string;
      readonly twiml: ConnectTwiml;
      readonly handle: CallHandle;
      readonly tracker: ScriptedPlaybackTracker | null;
    },
  ) {
    this.#host = host;
    this.#platform = platform;
    this.relay = openOnly(relay, (keys) => {
      this.#noteCut();
      this.#keys.push(keys);
    });
    this.number = parts.number;
    this.handle = parts.handle;
    this.callSid = platform.callSid;
    this.credentials = { twiml: parts.twiml, callSid: platform.callSid };
    if (parts.twiml.relayToken === null) throw new Error('The call got no relay token.');
    this.relayToken = parts.twiml.relayToken;
    this.#tracker = parts.tracker;
  }

  /** Dials from a number and connects. The welcome is the first line, not yet observed. */
  static async dial(host: PhoneHost, number: string, callSid: string): Promise<Caller> {
    const platform = platformFor(host.origin, callSid);
    const answer = await platform.dial({ fields: { From: number, Caller: number } });
    if (answer.status !== 200 || answer.twiml === null) {
      platform.close();
      throw new Error(`The call was not connected: status ${String(answer.status)}.`);
    }
    const before = connectedHandles(host.capture).length;
    const trackersBefore = host.trackers()?.length ?? 0;
    // After `end` the platform plays what it still has before it closes the socket: see `hearOut`.
    const relay = await platform.connect({ closeOnEnd: false });
    await host.waitFor(
      () => connectedHandles(host.capture).length > before && relay.utterances().length > 0,
      'the welcome of a new call',
    );
    const trackers = host.trackers();
    const tracker = trackers?.[trackersBefore] ?? null;
    if (trackers !== null && tracker === null) throw new Error('The call has no playback tracker.');
    return new Caller(host, platform, relay, {
      number,
      twiml: answer.twiml,
      handle: CallHandleSchema.parse(connectedHandles(host.capture).at(-1)),
      tracker,
    });
  }

  /* What the caller hears */

  /**
   * Every line since this was last asked, but for what the call read of its bill by itself. The end of
   * the test fails on a line never asked for.
   */
  heard(): string[] {
    const { said } = this.#apart();
    const lines = said.slice(this.#observed);
    this.#observed = said.length;
    if (lines.some(opensABill)) this.#billAt = this.#host.now();
    return lines;
  }

  /**
   * What the call has read of its bill by itself since this was last asked, by the log of the call. A
   * line that is not asked for here fails nothing: most tests are about something else. That none of
   * them stood between a question and its yes is seen each time that lines are asked for, and at the
   * end of the test.
   */
  read(): string[] {
    const { read } = this.#apart();
    const lines = read.slice(this.#observedRead);
    this.#observedRead = read.length;
    return lines;
  }

  #apart(): SaidApart {
    const lines = this.relay.utterances();
    if (lines.length !== this.#lines.said.length + this.#lines.read.length) {
      const records = this.#host.capture.records();
      this.#lines = apartFromTheReading(records, this.handle, lines);
      const sent = records.flatMap(({ call, event, priority }, place) =>
        call === this.handle && event === 'speechSent'
          ? [{ place, read: priority === 'reading' }]
          : [],
      );
      this.#watch?.(
        lines.flatMap((line, at) => {
          const entry = sent[at];
          return entry === undefined ? [] : [{ ...entry, line }];
        }),
        this.#cuts,
      );
    }
    return this.#lines;
  }

  /**
   * From now on this looks at all that the call has said whenever there are new lines: each time that
   * lines are asked for, and at the end of the test. It replaces the one before it.
   */
  watchLines(watch: Watch): void {
    this.#watch = watch;
  }

  get watched(): boolean {
    return this.#watch !== null;
  }

  /** The caller does something over what plays: none of it counts as told any more. */
  #noteCut(): void {
    const lines = this.playing();
    if (lines.length > 0) this.#cuts.push({ place: this.#host.capture.lines.length, lines });
  }

  /** Every line the call has said, also what it read of its bill by itself. It observes none. */
  lines(): readonly string[] {
    return this.relay.utterances();
  }

  /** Every line the call has said, but for what it read of its bill by itself. It observes none. */
  said(): readonly string[] {
    return this.#apart().said;
  }

  /** The lines that `heard`, `press` or `say` would give now. */
  unobserved(): readonly string[] {
    return this.#apart().said.slice(this.#observed);
  }

  /**
   * True once the server has ended the call itself. Its closing lines may still be playing: until
   * they are heard out the socket stays open, and what the caller does reaches the server.
   */
  ended(): boolean {
    return this.relay.endReceived();
  }

  /** Everything the caller said, for the check that no log line holds it. */
  spoken(): readonly string[] {
    return [...this.#spoken];
  }

  /** True when the caller has pressed these keys one after another, as a code is entered. */
  entered(keys: string): boolean {
    return this.#keys.join('').includes(keys);
  }

  /* What the caller does. Each throws when the call is closed, or when the server got nothing. */

  /** Presses keys and gives the lines heard since last asked, once everything has settled. */
  press(keys: string): Promise<string[]> {
    return this.#send(keys.length, () => {
      this.relay.press(keys);
    });
  }

  /**
   * Says something and gives the lines heard since last asked, once everything has settled. The first
   * words after "Connected.", and the first in a demo, come as on a phone, because the call uses them
   * only when it can tell that they began after the link or the start of the demo: the caller waits as
   * long after that as `waitToSpeakMs` says for these words, the platform reports that the caller
   * began to speak, the time it takes to speak passes, and the words come after it. Any other words
   * come at once, so that a test can count the time from them. `relay.say` always sends the words
   * alone, with no time passing.
   */
  say(text: string): Promise<string[]> {
    return this.#send(this.#linkedSinceSpeech() ? 3 : 1, () => {
      this.#spoken.push(text);
      return this.sendWords(text);
    });
  }

  /** Sends the words as `say` does, and nothing more: what the call answers is still to settle. */
  async sendWords(text: string): Promise<void> {
    if (this.#linkedSinceSpeech()) {
      const now = this.#host.now();
      await this.#host.pass(Math.max(0, (this.#billAt ?? now) + waitToSpeakMs(text) - now));
      await this.relay.speak(text, { pass: (ms) => this.#host.pass(ms) });
    } else {
      this.relay.say(text);
    }
    this.#linesAtSpeech = this.relay.utterances().length;
  }

  /** True when the call was linked, or its demo started, since the caller last said something. */
  #linkedSinceSpeech(): boolean {
    return this.relay.utterances().slice(this.#linesAtSpeech).some(opensABill);
  }

  /** A transcript the platform has not finished: never an utterance. */
  sayUnfinished(text: string): Promise<string[]> {
    return this.#send(1, () => {
      this.relay.sendFrame(relayFrame('promptPartial', { text }));
      this.#spoken.push(text);
    });
  }

  /**
   * Sends so many messages, settles, and sees in the log that the server got each of them. Several
   * sent in one go are first read by the server with its clock standing still: settling runs the
   * timers due now, also while messages still arrive, and a line could be said between two of them.
   * On a call that closes meanwhile `sync` ends with the socket, and the count below tells what was
   * lost.
   */
  async #send(messages: number, send: () => Promise<void> | void): Promise<string[]> {
    const before = this.#received();
    this.#noteCut();
    await send();
    if (messages > 1) await this.relay.sync();
    await this.#host.settle();
    if (this.#received() - before < messages) {
      throw new Error('The server did not get what the caller sent: the call was closing.');
    }
    return this.heard();
  }

  /** How many messages of this call the server has received. */
  #received(): number {
    return this.#host.capture
      .records()
      .filter(({ msg, call }) => msg === 'relay message received' && call === this.handle).length;
  }

  /**
   * Cuts off everything still playing, as the platform reports speech over it: it never finishes.
   * The call is then silent until the caller has been quiet: `alertQuietMs` for the answer to a key,
   * longer for a readback that is read again. `say` after this is the speech that cut it off.
   */
  interrupt(): Promise<string[]> {
    return this.#send(1, () => {
      this.relay.interrupt(SPOKEN_SO_FAR);
      for (const { id } of this.#playing()) this.#cutOff.add(id);
      this.#played = this.relay.utterances().length;
    });
  }

  #playing(): ReturnType<ScriptedPlaybackTracker['sent']> {
    const tracker = this.#tracker;
    if (tracker === null) return [];
    return tracker
      .sent()
      .filter(({ id }) => tracker.answer(id) === 'not-finished' && !this.#cutOff.has(id));
  }

  /** The lines still playing, in order. A test can press or interrupt while there are any. */
  playing(): readonly string[] {
    return this.#tracker === null
      ? this.relay.utterances().slice(this.#played)
      : this.#playing().map(({ text }) => text);
  }

  /**
   * Hears every line sent so far to its end: the clock passes the time they take to play, and then,
   * not before, the tracker reports each as finished. The app with the fail-closed tracker never
   * learns that a line finished; there only the time passes. Once the server has ended the call and
   * its last line has been heard out, the platform closes the socket, and the call is closed.
   */
  async hearOut(): Promise<void> {
    const lines = this.#playing();
    const playing = this.playing();
    this.#played = this.relay.utterances().length;
    await this.#host.pass(playing.reduce((sum, line) => sum + playingMs(line, this.wordMs), 0));
    for (const { id } of lines) {
      if (!this.#cutOff.has(id)) this.#tracker?.finish(id);
    }
    await this.#host.settle();
    if (this.ended() && this.playing().length === 0 && this.relay.closeInfo() === null) {
      await this.#closeSocket();
      await this.#host.settle();
    }
  }

  async #closeSocket(): Promise<void> {
    this.relay.hangUp();
    await this.relay.closed;
    await this.#host.waitFor(() => this.#tornDown(), 'the end of a call');
  }

  /** Hears out every line, also those sent meanwhile, until nothing is playing. */
  async hearEverythingOut(): Promise<void> {
    for (let turns = 0; this.playing().length > 0; turns += 1) {
      if (turns > 20) throw new Error('The call does not stop talking.');
      await this.hearOut();
    }
  }

  /** Hears a readback out and lets the guard window pass: the next 1 is a fresh 1. */
  async hearReadbackOut(): Promise<void> {
    await this.hearOut();
    await this.#host.pass(this.#host.config.timing.consentGuardMs);
  }

  /**
   * Ends the call the way given, and waits until the relay and the register's services have let go
   * of it. Gives the platform's answer to the status callback, or null when none was posted.
   */
  async hangUp(how: HangUp = 'socket'): Promise<HttpAnswer | null> {
    this.#hungUp = true;
    let answer: HttpAnswer | null = null;
    if (how === 'status' || how === 'statusThenSocket') {
      answer = await this.#platform.postStatus(ENDED_STATUS);
    }
    if (how === 'status') {
      await this.#host.waitFor(() => this.#tornDown(), 'the end of a call that hung up');
    } else {
      await this.#closeSocket();
    }
    if (how === 'socketThenStatus') answer = await this.#platform.postStatus(ENDED_STATUS);
    if (how === 'dropped') answer = await this.#platform.postStatus(DROPPED_STATUS);
    await this.#host.settle();
    return answer;
  }

  /** The platform's callback after a relay socket that is already gone, as after a restart. */
  async reportDropped(origin: string): Promise<HttpAnswer> {
    const platform = platformFor(origin, this.callSid);
    const answer = await platform.postStatus(DROPPED_STATUS);
    platform.close();
    return answer;
  }

  #tornDown(): boolean {
    const mine = this.#host.capture.records().filter(({ call }) => call === this.handle);
    return (
      mine.some(({ msg }) => msg === 'relay call ended') &&
      mine.some(({ msg }) => msg === 'call torn down')
    );
  }

  /** True once this test hung the call up or the server ended it. */
  get over(): boolean {
    return this.#hungUp || this.ended() || this.relay.closeInfo() !== null;
  }

  /** Closes the sockets of this call, for the end of a test. */
  close(): void {
    this.#platform.close();
  }
}

/**
 * The relay socket with every send refused once it is closed: the socket itself would drop the frame
 * without a word, and a test that expects no answer would pass with nothing sent.
 */
function openOnly(relay: RelayCall, onKeys: (keys: string) => void): RelayCall {
  const open = (): RelayCall => {
    if (relay.closeInfo() !== null) {
      throw new Error('The call is closed: nothing can be sent on it.');
    }
    return relay;
  };
  return {
    ...relay,
    press(keys) {
      open().press(keys);
      onKeys(keys);
    },
    say(text, options) {
      open().say(text, options);
    },
    interrupt(spokenSoFar) {
      open().interrupt(spokenSoFar);
    },
    platformError(description) {
      open().platformError(description);
    },
    sendInfo(fields) {
      open().sendInfo(fields);
    },
    sendFrame(frame) {
      open().sendFrame(frame);
    },
    sendRaw(frame) {
      open().sendRaw(frame);
    },
    // Async, so that a call that is closed rejects and does not throw.
    speak: async (text, options) => open().speak(text, options),
  };
}

function connectedHandles(capture: LineCapture): unknown[] {
  return capture
    .records()
    .filter(({ msg }) => msg === 'relay call connected')
    .map(({ call }) => call);
}

function platformFor(origin: string, callSid: string): MockRelayCaller {
  return createMockRelayCaller({
    target: origin,
    publicBaseUrl: PUBLIC_BASE_URL,
    accountSid: LOCAL_VALUES.accountSid,
    signingSecret: LOCAL_VALUES.signingSecret,
    callSid,
  });
}

/** A well-formed call identifier with digits in it, distinct for each index below 16. */
export function callSidFor(index: number): string {
  const hex = '0123456789abcdef';
  if (index >= hex.length) throw new Error('A test has at most 16 calls.');
  return 'CA' + (hex.slice(index) + hex.slice(0, index)).repeat(2);
}

/** Opens a relay socket with a token and call identifier that were not given out for it. */
export async function presentRelayCredentials(
  host: PhoneHost,
  credentials: RelayCredentials,
): Promise<RelayAttempt> {
  const platform = platformFor(host.origin, credentials.callSid);
  try {
    const relay = await platform.connect({ twiml: credentials.twiml });
    await host.waitFor(
      () => relay.closeInfo() !== null || relay.messages().length > 0,
      'what comes of old relay credentials',
    );
    return { refusedStatus: null, close: relay.closeInfo(), lines: relay.utterances() };
  } catch (error) {
    if (!(error instanceof HandshakeRefusedError)) throw error;
    return { refusedStatus: error.status, close: null, lines: [] };
  } finally {
    platform.close();
  }
}
