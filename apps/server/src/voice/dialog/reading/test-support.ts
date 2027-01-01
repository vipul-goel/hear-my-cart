import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  SkuSchema,
  VersionSchema,
  type Sku,
} from '@hear-my-cart/contracts';
import { createCatalog, type Catalog } from '@hear-my-cart/domain/catalog';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import fixture from '../../../../../../fixtures/basket.json' with { type: 'json' };
import {
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type { Question } from '../../../services/facade.js';
import {
  createCallSession,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
  type CallFlow,
  type FlowSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SentUtterance,
  type SpeechPriority,
} from '../../session/index.js';
import { inbound, type Wire } from '../../session/playback/test-support.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { watchSessions } from '../controller/watched-session.js';
import { yesNo } from '../spoken/index.js';
import { createReadingDialog, type ReadingDialog, type ReadingPlace } from './index.js';
import type { ReadingOptions } from './types.js';

/*
 * The reading of the bill in one call, for its own tests: a real call session (speech queue, consent
 * gate, playback tracker) over a fake socket, the fake facades with an in-memory bill, and a small
 * flow in the place of the conversation, which hands on what the conversation hands on. What the
 * conversation would know, such as an open menu, is set by the test. Time moves only on the fake
 * scheduler.
 *
 * After each test every call it built is checked: no line of the reading was sent while a
 * confirmation was pending, no step of the reading failed, and no log line holds an item, an amount
 * or a key. Nothing here is used by production code.
 */

export const skuOf = (sku: string): Sku => SkuSchema.parse(sku);
export const COFFEE = skuOf('COF-I');
export const RICE = skuOf('RIC');
export const BREAD = skuOf('BRD');
export const TEA = skuOf('TEA');

export const READBACK = 'Remove instant coffee? Please say yes or no.';

/** The items of the demo store and as many more of made-up ones: a bill that takes several lines. */
const MADE = ['sugar', 'salt', 'honey', 'oats', 'soap', 'milk'] as const;

/** A catalog of eleven items, with the one offer of the demo store. */
export function longCatalog(): Catalog {
  const made = createCatalog({
    ...fixture,
    catalog: [
      ...fixture.catalog,
      ...MADE.map((name, at) => ({
        sku: `MAD-${String(at + 1)}`,
        variant: 'std',
        name: `${name.charAt(0).toUpperCase()}${name.slice(1)}`,
        spokenName: name,
        size: '500 g',
        unit: 'packet',
        unitPlural: 'packets',
        unitPricePaise: 1_000 * (at + 1),
      })),
    ],
  });
  if (!made.ok) throw new Error('The longer catalog was refused.');
  return made.value;
}

/** One of each of the first so many items of the longer catalog. */
export const oneOfEach = (count: number): readonly FakeLineSeed[] =>
  longCatalog()
    .items.slice(0, count)
    .map(({ sku }) => ({ sku, quantity: 1 }));

/** An utterance the socket has taken. */
export interface SentLine {
  readonly at: number;
  readonly priority: SpeechPriority;
  readonly text: string;
}

export interface ReadingHarnessOptions {
  /** The lines on the bill as the call gets it. Default: none. */
  readonly lines?: readonly FakeLineSeed[];
  readonly catalog?: Catalog;
  /** What the playback tracker can say. Default: nothing, as on a phone call. */
  readonly tracker?: 'failClosed' | 'scripted';
  readonly reading?: ReadingOptions;
}

export interface ReadingHarness {
  readonly scheduler: FakeScheduler;
  readonly config: AppConfig;
  readonly facades: FakeFacades;
  readonly reading: ReadingDialog;
  /** The conversation's view of the session. */
  readonly session: FlowSession;
  readonly capture: LineCapture;
  /** With `tracker: 'scripted'`, what says that a line has finished or was cut off. */
  readonly played: ScriptedPlaybackTracker;
  /** What the conversation would say of itself (`ReadingCall`), and whether the socket throws at a send. */
  readonly state: {
    workingOut: boolean;
    menuOpen: boolean;
    mayAsk: boolean;
    mayOffer: boolean;
    sendFails: boolean;
  };
  /** Every place that the reading told to go on from, oldest first. */
  readonly places: (number | null)[];
  /** What the flow does with the words of the caller, after the reading has heard of them. */
  onSpeech: (words: string) => void;
  /** The reading begins, as when the call gets its bill. */
  start(): void;
  /** The render function of the last line said, as the conversation knows it for a repeat. */
  lastSaid(): (() => string) | null;
  /** Every utterance sent, oldest first. */
  lines(): readonly SentLine[];
  /** The texts sent since this was asked last. */
  fresh(): string[];
  /** The same, each after the milliseconds from the moment this was asked last. */
  timed(): (readonly [afterMs: number, text: string])[];
  advance(ms: number): void;
  /** Moves the time on until nothing more was sent for a minute, and gives the texts. */
  heardOut(): string[];
  /** Queues a line of the call that is none of the reading. */
  say(priority: SpeechPriority, words: string, states?: readonly Question[]): void;
  /** Opens a confirmation. */
  ask(): void;
  /** Messages of the platform, one after the other. */
  hear(...wires: readonly Wire[]): void;
}

const built: ReadingHarness[] = [];
/** The texts that a call sent while a confirmation was pending. */
const sentWhilePending = new WeakMap<ReadingHarness, SentLine[]>();

const ITEM_WORDS =
  /\b(?:coffee|bread|rice|tea|sugar|salt|honey|oats|soap|milk|packets?|loaf|rupees)\b/i;

afterEach(() => {
  for (const h of built.splice(0)) {
    const between = (sentWhilePending.get(h) ?? []).filter(
      ({ priority }) => priority === 'reading',
    );
    expect(between, 'lines of the reading between a question and its yes').toEqual([]);
    const failed = h.capture.records().filter(({ event }) => event === 'readingFailed');
    expect(failed, 'steps of the reading that failed').toEqual([]);
    const logged = h.capture.textWithoutLoggerNumbers();
    expect(logged).not.toMatch(ITEM_WORDS);
    expect(logged).not.toMatch(KEYPAD_CHARACTER);
  }
});

function configForTests(): AppConfig {
  // Built at run time: a well-formed session secret, never a real one.
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The default configuration was refused.');
  return loaded.config;
}

export function readingHarness(options: ReadingHarnessOptions = {}): ReadingHarness {
  const scheduler = createFakeScheduler(1_000_000);
  const config = configForTests();
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('readingcall');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const facades = createFakeFacades({
    clock: scheduler,
    call: handle,
    lines: options.lines ?? [],
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
  });
  const reading = createReadingDialog(
    { facades, clock: scheduler, scheduler, logger, config },
    options.reading ?? {},
  );

  const lines: SentLine[] = [];
  const whilePending: SentLine[] = [];
  const scripted = createScriptedPlaybackTracker();
  const tracker: PlaybackTracker =
    options.tracker === 'scripted' ? scripted : createFailClosedPlaybackTracker();
  const noted: PlaybackTracker = {
    variant: tracker.variant,
    utteranceSent(utterance: SentUtterance) {
      const line = { at: utterance.sentAt, priority: utterance.priority, text: utterance.text };
      lines.push(line);
      if (callSession.gate.pending() !== null) whilePending.push(line);
      tracker.utteranceSent(utterance);
    },
    observe: (message) => {
      tracker.observe(message);
    },
    answer: (id) => tracker.answer(id),
    onChange: (listener) => tracker.onChange(listener),
    observedShapes: () => tracker.observedShapes(),
  };

  const state = {
    workingOut: false,
    menuOpen: false,
    mayAsk: true,
    mayOffer: true,
    sendFails: false,
  };
  const watched = watchSessions(
    () => state.menuOpen,
    undefined,
    ({ priority, words, states }) => {
      reading.said({ priority, words, states: states?.() ?? [] });
    },
  );
  const placeOf = new Map<() => void, ReadingPlace>();
  const flow: CallFlow = {
    prompts: sessionPrompts,
    started: () => undefined,
    key: () => {
      reading.caller('key');
    },
    digitsCollected: () => undefined,
    speech: ({ text }) => {
      reading.caller('words');
      h.onSpeech(text);
    },
    consented: () => undefined,
    confirmationEnded: () => {
      reading.changed();
    },
    gateKey: () => {
      reading.caller('key');
    },
    gateAnswer: () => {
      reading.caller('words');
    },
    callerActive: () => {
      reading.caller('sound');
    },
    lineSent: (words) => {
      const place = reading.sent(words);
      const finished = (): void => {
        reading.finished(place);
      };
      placeOf.set(finished, place);
      return finished;
    },
    linesCut: ({ by, lines: cut }) => {
      const places = cut.flatMap((line) => {
        const place = placeOf.get(line);
        return place === undefined ? [] : [place];
      });
      reading.cut(places, by);
    },
    ended: () => {
      reading.stop();
    },
  };
  const callSession = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: {
      open: true,
      send: () => {
        if (state.sendFails) throw new Error('the socket failed');
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker: noted,
    flow,
    readAnswer: yesNo,
  });
  facades.query.onNotice((notice) => {
    reading.noticed(notice);
  });
  const session = watched.viewOf(callSession);

  let read = 0;
  let readAt = scheduler.now();
  const h: ReadingHarness = {
    scheduler,
    config,
    facades,
    reading,
    session,
    capture,
    played: scripted,
    state,
    places: [],
    onSpeech: () => undefined,
    start() {
      reading.start({
        session,
        workingOut: () => state.workingOut,
        menuOpen: () => state.menuOpen,
        mayAsk: () => state.mayAsk && !session.paused(),
        mayOffer: () => state.mayOffer,
        goOnFrom: (place) => {
          h.places.push(place);
        },
      });
    },
    lastSaid: () => watched.lastSaid(session),
    lines: () => lines,
    fresh: () => h.timed().map(([, text]) => text),
    timed() {
      const from = readAt;
      const more = lines.slice(read).map(({ at, text }) => [at - from, text] as const);
      read = lines.length;
      readAt = scheduler.now();
      return more;
    },
    advance(ms) {
      scheduler.advanceBy(ms);
    },
    heardOut() {
      for (let count = -1; count !== lines.length;) {
        count = lines.length;
        scheduler.advanceBy(60_000);
      }
      return h.fresh();
    },
    say(priority, words, states = []) {
      session.speech.say({ priority, render: () => words, states: () => states });
    },
    ask() {
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
        targetVersion: VersionSchema.parse(5),
        currentTargetVersion: () => VersionSchema.parse(5),
        readback: () => READBACK,
        expiresAt: scheduler.now() + 45_000,
      });
    },
    hear(...wires) {
      for (const wire of wires) callSession.onMessage(inbound(wire));
    },
  };
  sentWhilePending.set(h, whilePending);
  built.push(h);
  callSession.start();
  return h;
}

/** The harness with the reading begun and everything said that was on the bill. */
export function readingUnderWay(options: ReadingHarnessOptions = {}): ReadingHarness {
  const h = readingHarness(options);
  h.start();
  h.heardOut();
  return h;
}
