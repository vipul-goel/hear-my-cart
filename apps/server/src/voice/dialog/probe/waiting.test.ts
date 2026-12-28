import { CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeIntentProvider } from '../../../ai/index.js';
import { loadConfig } from '../../../config/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import { createCallSession, createScriptedPlaybackTracker } from '../../session/index.js';
import {
  probeConsentReadback,
  probeGreeting,
  probeNotUnderstood,
  probePaused,
  probeUnderstood,
} from '../../templates/index.js';
import { oneMoment } from '../../templates/waiting.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { WAITING_LINE_AFTER_MS } from '../controller/waiting-line.js';
import { createCallFlow } from './index.js';

/*
 * The one question of the keypad test when it takes longer than usual (docs/FEATURES.md, F08): the
 * same line under the same rule as in the full conversation, on the real call session.
 */

const QUESTION = 'what is the total';
const SLOW_MS = 2_500;
const READBACK = probeConsentReadback();

function probeCall(delayMs: number) {
  const scheduler = createFakeScheduler(1_000_000);
  const loaded = loadConfig(
    { VOICE_FLOW: 'probe' },
    { generateSessionSecret: () => 's'.repeat(48) },
  );
  if (!loaded.ok) throw new Error('expected a configuration');
  const { config } = loaded;
  const handle = CallHandleSchema.parse('probecall');
  const logger = createLogger({ destination: createLineCapture().destination });
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
  });
  intents.script(QUESTION, { kind: 'intent', intent: { kind: 'query', field: 'total' }, delayMs });
  const spoken: string[] = [];
  let read = 0;
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'c'.repeat(32)) },
    port: {
      open: true,
      send: (message) => {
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
    tracker: createScriptedPlaybackTracker(),
    flow: createCallFlow({ call: handle, config, logger, clock: scheduler, scheduler, intents }),
  });
  session.start();
  return {
    session,
    scheduler,
    config,
    pass: (ms: number) => scheduler.advanceByAsync(ms),
    deliver(wire: Record<string, unknown>) {
      const message = relayMessages.parseInbound(JSON.stringify(wire));
      if (message.type === 'setup') throw new Error('not a call message');
      session.onMessage(message);
    },
    fresh() {
      const more = spoken.slice(read);
      read = spoken.length;
      return more;
    },
  };
}

type ProbeCall = ReturnType<typeof probeCall>;

/** The call has been greeted and has just been asked its question. */
async function asked(delayMs: number): Promise<ProbeCall> {
  const call = probeCall(delayMs);
  await call.pass(0);
  expect(call.fresh()).toEqual([probeGreeting()]);
  call.deliver({ type: 'prompt', voicePrompt: QUESTION, last: true });
  await call.pass(0);
  return call;
}

describe('[F08] the question of the keypad test', () => {
  it('[F08] a slow one gets "One moment." once, then what it got before: the answer, the total and the readback', async () => {
    const call = await asked(SLOW_MS);
    await call.pass(WAITING_LINE_AFTER_MS - 1);
    expect(call.fresh()).toEqual([]);
    await call.pass(1);
    expect(call.fresh()).toEqual([oneMoment()]);
    await call.pass(SLOW_MS - WAITING_LINE_AFTER_MS);
    const [understood, total, readback, ...more] = call.fresh();
    expect(understood).toBe(probeUnderstood('query'));
    expect(total).toBe('The sample bill total is one thousand one hundred forty rupees.');
    expect(readback).toBe(READBACK);
    expect(more).toEqual([]);
    expect(call.session.gate.pending()).toMatchObject({ state: 'reading', interruptions: 0 });
  });

  it('[T12] one that is given up gets "One moment." once and then the failure line', async () => {
    const call = await asked(60_000);
    await call.pass(call.config.timing.modelTimeoutMs);
    expect(call.fresh().slice(0, 2)).toEqual([oneMoment(), probeNotUnderstood('timeout')]);
  });

  it('[F08] a quick one gets its answer alone', async () => {
    const call = await asked(WAITING_LINE_AFTER_MS - 1);
    await call.pass(10_000);
    expect(call.fresh()).not.toContain(oneMoment());
  });

  it('[F08] a key goes on to the keypad test, and the line is not said there', async () => {
    const call = await asked(SLOW_MS);
    await call.pass(1_000);
    call.deliver({ type: 'dtmf', digit: '5' });
    await call.pass(10_000);
    const said = call.fresh();
    expect(said).toContain(READBACK);
    expect(said).not.toContain(oneMoment());
  });

  it('[F08] a pause, and the end of the call, each keep it from being said', async () => {
    const paused = await asked(SLOW_MS);
    await paused.pass(1_000);
    paused.deliver({ type: 'dtmf', digit: '*' });
    await paused.pass(10_000);
    expect(paused.fresh()).toEqual([probePaused()]);

    const over = await asked(SLOW_MS);
    await over.pass(1_000);
    over.session.onClosed('socket');
    await over.pass(10_000);
    expect(over.fresh()).toEqual([]);
    expect(over.scheduler.pendingCount()).toBe(0);
  });
});
