import { CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeIntentProvider } from '../../../ai/index.js';
import { loadConfig } from '../../../config/index.js';
import { KEYPAD_CHARACTER, createLineCapture, createLogger } from '../../../logging/index.js';
import { createCallSession, createPlaybackTracker } from '../../session/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  playedOut,
  sentencesOf,
  type Wire,
} from '../../session/playback/test-support.js';
import {
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeUnderstood,
} from '../../templates/index.js';
import { relayMessages, traceViewOf } from '../../twilio/messages/index.js';
import type { RelayCallMessage, RelayTurnState } from '../../twilio/types.js';
import { createCallFlow } from './index.js';
import { watchTimers } from './test-support.js';

/*
 * Measuring on the keypad test how early the platform reports that a caller has begun to speak: a
 * key, and right after it an utterance, six times in one call. The real call session, the real event
 * tracker and the real logger, with a line for each message as the relay socket writes it. The
 * logger's clock is moved along with the call's, so that the times in the log are those of the call.
 */

const START = 1_000_000;
const QUESTION = 'what is the total';
const TOTAL_LINE = 'The sample bill total is one thousand one hundred forty rupees.';
const READBACK = probeConsentReadback();
/** What the caller says after each key. It must never reach the log. */
const WORD = 'Markerword';

/** From the opening of the keypad test to the end of its message, as long as on a live call. */
const HEARD_OUT_MS = 10_630;
/** From the end of the message to the first key. */
const FIRST_KEY_MS = 2_220;

const promptOf = (text: string, last: boolean, turnState: RelayTurnState): Wire => ({
  type: 'prompt',
  voicePrompt: text,
  lang: 'en-US',
  last,
  turnState,
});

/** The message a frame is read as. A prompt is given its turn state here, by hand. */
function readWire(wire: Wire): RelayCallMessage {
  const message = relayMessages.parseInbound(JSON.stringify(wire));
  if (message.type === 'setup') throw new Error('not a call message');
  return message.type === 'prompt'
    ? { ...message, turnState: wire.turnState as RelayTurnState }
    : message;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
});
afterEach(() => {
  vi.useRealTimers();
});

function measuringCall() {
  const scheduler = createFakeScheduler(START);
  const loaded = loadConfig(
    { VOICE_FLOW: 'probe', PLAYBACK_TRACKER: 'event' },
    { generateSessionSecret: () => 's'.repeat(48) },
  );
  if (!loaded.ok) throw new Error('expected a configuration');
  const { config } = loaded;
  const handle = CallHandleSchema.parse('probecall');
  const capture = createLineCapture();
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
  });
  intents.script(QUESTION, { kind: 'intent', intent: { kind: 'query', field: 'total' } });
  const timersOfFlow = watchTimers(scheduler);
  const spoken: string[] = [];
  const types: string[] = [];
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'c'.repeat(32)) },
    port: {
      open: true,
      send: (message) => {
        types.push(message.type);
        if (message.type === 'text') spoken.push(message.token);
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker: createPlaybackTracker(config.playbackTracker, { clock: scheduler, logger }),
    flow: createCallFlow({
      call: handle,
      config,
      logger,
      clock: scheduler,
      scheduler: timersOfFlow,
      intents,
    }),
  });
  session.start();
  return {
    session,
    config,
    capture,
    spoken,
    types,
    now: () => scheduler.now(),
    /** The delays of the timers that the flow itself has set and that are still to fire. */
    flowTimers: () => timersOfFlow.live(),
    /** Time passes, on the logger's clock too. */
    async pass(ms: number) {
      await scheduler.advanceByAsync(ms);
      vi.setSystemTime(scheduler.now());
    },
    /** Messages arrive, one after another. */
    hear(...wires: readonly Wire[]) {
      for (const wire of wires) {
        const message = readWire(wire);
        logger.info(
          { event: 'relayMessage', ...traceViewOf(JSON.stringify(wire), message) },
          'relay message received',
        );
        session.onMessage(message);
      }
    },
  };
}

type MeasuringCall = ReturnType<typeof measuringCall>;

/** The call has asked its question and heard the keypad test's message to its end. */
async function heardOut(): Promise<{ call: MeasuringCall; openedAt: number }> {
  const call = measuringCall();
  await call.pass(0);
  call.hear(...playedOut(probeGreeting()));
  await call.pass(2_000);
  call.hear(promptOf(QUESTION, true, 'end'));
  await call.pass(0);
  const openedAt = call.now();
  const lines = [probeUnderstood('query'), TOTAL_LINE, READBACK];
  expect(call.spoken).toEqual([probeGreeting(), ...lines]);
  await call.pass(HEARD_OUT_MS);
  call.hear(...playedOut(...lines));
  return { call, openedAt };
}

/** A key and the utterance after it: when each part came, by the call's clock. */
interface Pair {
  readonly key: number;
  readonly sign: number;
  readonly words: number;
}

/** The pairs as someone reads them from the log alone: by type, by the fixed words and by time. */
function pairsInLog(call: MeasuringCall, from: number): Partial<Pair>[] {
  const pairs: { key?: number; sign?: number; words?: number }[] = [];
  for (const line of call.capture.records()) {
    const time = line.time as number;
    if (line.event !== 'relayMessage' || time < from) continue;
    if (line.relayType === 'dtmf') {
      pairs.push({ key: time });
      continue;
    }
    const pair = pairs.at(-1);
    if (pair === undefined) continue;
    const reportsStart =
      (line.name === 'clientSpeaking' && line.speaking === 'on') ||
      (line.relayType === 'prompt' && line.part === 'unfinished' && line.turnState === 'start');
    if (reportsStart) pair.sign ??= time;
    if (line.relayType === 'prompt' && line.part === 'final') pair.words ??= time;
  }
  return pairs;
}

/** From one key to the next, five times, and then from the last one to the 1. */
const SPACINGS: readonly (readonly [name: string, gaps: readonly number[]])[] = [
  ['as far apart as on a live call', [8_540, 8_241, 6_360, 8_540, 8_241, 5_160]],
  ['with a long wait between them', [15_000, 15_000, 15_000, 15_000, 15_000, 15_000]],
];
/** From each key to the words after it. The first four are those of a live call. */
const WORDS_AFTER_MS: readonly number[] = [1_554, 1_754, 1_928, 1_998, 1_700, 1_998];
/** From each key to the first sign of speech. Made up: this is what a call has to show. */
const SIGN_AFTER_MS: readonly number[] = [310, 450, 620, 540, 380, 700];

describe('[F08] measuring on the keypad test when speech is first reported', () => {
  it.each(SPACINGS)(
    '[F08] six pairs of a key and an utterance, %s, fit into one keypad test, get no line, and are told apart in the log',
    async (_name, gaps) => {
      const { call, openedAt } = await heardOut();
      await call.pass(FIRST_KEY_MS);
      expect(call.session.gate.pending()?.state).toBe('armed');
      const saidBefore = call.spoken.length;
      const from = call.now();

      const pairs: Pair[] = [];
      for (const [index, gap] of gaps.entries()) {
        const key = call.now();
        const signAfter = SIGN_AFTER_MS[index] ?? 0;
        const wordsAfter = WORDS_AFTER_MS[index] ?? 0;
        call.hear(keyPress('5'));
        await call.pass(signAfter);
        // Either report can be the first of the two.
        const signs = [CALLER_ON, promptOf('Marker', false, 'start')];
        const [first = CALLER_ON, second = CALLER_ON] = index % 2 === 0 ? signs : signs.reverse();
        call.hear(first);
        await call.pass(20);
        call.hear(second, promptOf('Markerwo', false, 'interim'));
        await call.pass(wordsAfter - signAfter - 20);
        call.hear(CALLER_OFF, promptOf(WORD, true, 'end'));
        pairs.push({ key, sign: key + signAfter, words: key + wordsAfter });
        await call.pass(gap - wordsAfter);
      }

      // Nothing was said in between, so nothing waits to be heard out, and the test still waits.
      expect(call.spoken).toHaveLength(saidBefore);
      expect(call.session.speech.waiting()).toBe(0);
      expect(call.session.gate.pending()?.state).toBe('armed');
      expect(call.now() - openedAt).toBeGreaterThan(45_000);
      expect(call.now() - openedAt).toBeLessThan(120_000);
      expect(pairsInLog(call, from)).toEqual(pairs);

      call.hear(keyPress('1'));
      await call.pass(0);
      expect(call.spoken.slice(saidBefore)).toEqual([probeConsentResult('fresh'), probeGoodbye()]);
      expect(call.types.at(-1)).toBe('end');

      const text = call.capture.textWithoutLoggerNumbers();
      expect(text).not.toContain('Marker');
      expect(text).not.toMatch(KEYPAD_CHARACTER);
    },
  );

  it.each(SPACINGS)(
    '[F08] the question said over the greeting, six pairs of a 5 and words, %s, and then a 1: the keypad test adds no line before the 1, and the flow has no timer there',
    async (_name, gaps) => {
      const call = measuringCall();
      await call.pass(0);
      const [opening = '', cut = ''] = sentencesOf(probeGreeting());
      call.hear(SPEECH_ON, piece(opening));
      await call.pass(4_000);
      // The caller speaks over the greeting, which is cut off.
      call.hear(CALLER_ON, promptOf('what', false, 'start'), ...cutOff(cut));
      await call.pass(600);
      call.hear(promptOf('what is the', false, 'interim'));
      await call.pass(500);
      call.hear(CALLER_OFF, promptOf(QUESTION, true, 'end'));
      await call.pass(0);
      const openedAt = call.now();
      const lines = [probeUnderstood('query'), TOTAL_LINE, READBACK];
      const saidBefore = [probeGreeting(), ...lines];
      expect(call.spoken).toEqual(saidBefore);
      expect(call.flowTimers()).toEqual([]);

      await call.pass(HEARD_OUT_MS);
      call.hear(...playedOut(...lines));
      await call.pass(FIRST_KEY_MS);
      expect(call.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });

      for (const [index, gap] of gaps.entries()) {
        const signAfter = SIGN_AFTER_MS[index] ?? 0;
        const wordsAfter = WORDS_AFTER_MS[index] ?? 0;
        call.hear(keyPress('5'));
        expect(call.flowTimers()).toEqual([]);
        await call.pass(signAfter);
        call.hear(CALLER_ON, promptOf('Marker', false, 'start'));
        expect(call.flowTimers()).toEqual([]);
        await call.pass(wordsAfter - signAfter);
        call.hear(CALLER_OFF, promptOf(WORD, true, 'end'));
        expect(call.flowTimers()).toEqual([]);
        await call.pass(gap - wordsAfter);
        expect(call.spoken).toEqual(saidBefore);
        expect(call.session.gate.pending()?.state).toBe('armed');
      }
      expect(call.now() - openedAt).toBeLessThan(120_000);

      call.hear(keyPress('1'));
      await call.pass(0);
      expect(call.spoken).toEqual([...saidBefore, probeConsentResult('fresh'), probeGoodbye()]);
      expect(call.types.at(-1)).toBe('end');
      expect(call.flowTimers()).toEqual([]);
    },
  );

  it.each(['0', '3', '4', '5', '6', '8', '9', '#'])(
    '[F08] once the message has been heard out the key %s is ignored: no line, and the test still waits',
    async (key) => {
      const { call } = await heardOut();
      await call.pass(FIRST_KEY_MS);
      const saidBefore = call.spoken.length;
      call.hear(keyPress(key));
      await call.pass(call.config.timing.alertQuietMs);
      expect(call.spoken).toHaveLength(saidBefore);
      expect(call.session.gate.pending()?.state).toBe('armed');
    },
  );
});
