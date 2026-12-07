import {
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeUnderstood,
} from '@hear-my-cart/server/voice/templates';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createScriptedVoiceApp,
  type RelayCall,
  type ScriptedVoiceApp,
} from '../../support/mock-relay-caller/index.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  callerFor,
  closeCallers,
  expectCleanLog,
  flush,
  linesWith,
  localVoiceEnv,
} from './voice-call.js';

/*
 * The probe keypad test over the real signed webhook and signed relay socket, on the test-side
 * voice app whose calls use the scripted playback tracker: the only way a readback can be declared
 * finished, and so the only way a fresh key can be shown.
 */

const READBACK = probeConsentReadback();
const CONSENT_LOG = 'consent was given';

const apps = new Set<ScriptedVoiceApp>();

afterEach(async () => {
  closeCallers();
  await Promise.all([...apps].map((app) => app.close()));
  apps.clear();
});

async function scriptedApp(): Promise<ScriptedVoiceApp> {
  const app = await createScriptedVoiceApp({ env: localVoiceEnv() });
  apps.add(app);
  return app;
}

/** Declares that the readback sent most recently on the app's only call finished playing. */
function finishReadback(app: ScriptedVoiceApp): void {
  const [tracker] = app.trackers();
  if (tracker === undefined) throw new Error('no call is connected');
  const readback = tracker
    .sent()
    .filter((utterance) => utterance.text === READBACK)
    .at(-1);
  if (readback === undefined) throw new Error('no readback was sent');
  tracker.finish(readback.id);
}

/** Dials, connects, hears the greeting, asks the question and hears the readback. */
async function toKeypadTest(app: ScriptedVoiceApp): Promise<{
  readonly call: RelayCall;
  readonly relayToken: string;
}> {
  const caller = callerFor(app.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
  const answer = await caller.dial();
  const relayToken = answer.twiml?.relayToken;
  if (relayToken === undefined || relayToken === null) throw new Error('expected a relay token');
  const call = await caller.connect();
  await flush(call, app.scheduler);
  expect(call.utterances()).toEqual([probeGreeting()]);
  call.say('what is the total for the pineapple marmalade');
  await flush(call, app.scheduler);
  expect(call.utterances().slice(1, 2)).toEqual([probeUnderstood('query')]);
  expect(call.utterances().at(-1)).toBe(READBACK);
  expect(app.trackers()).toHaveLength(1);
  return { call, relayToken };
}

describe('[T06] the probe keypad test over the signed socket with the scripted tracker', () => {
  it('[T06] an early key, a key after an interruption and a fresh key are each classified correctly, with one consent after the fresh key only', async () => {
    const app = await scriptedApp();
    const { call, relayToken } = await toKeypadTest(app);
    const { coalesceMs, alertQuietMs, consentGuardMs } = app.config.timing;

    // Early: the readback has not finished playing.
    call.press('1');
    await flush(call, app.scheduler, coalesceMs);
    expect(call.utterances().at(-1)).toBe(probeConsentResult('early'));
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(0);

    // Early: the readback finished, but the guard window has not passed.
    finishReadback(app);
    call.press('1');
    await flush(call, app.scheduler, coalesceMs);
    expect(call.heard(probeConsentResult('early'))).toBe(2);
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(0);

    // Interrupted: the caller interrupted the readback, then pressed 1.
    call.press('7');
    await flush(call, app.scheduler);
    expect(call.heard(READBACK)).toBe(2);
    call.interrupt('This is a keypad test');
    call.press('1');
    await flush(call, app.scheduler, coalesceMs);
    expect(call.utterances().at(-1)).toBe(probeConsentResult('interrupted'));
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(0);
    await flush(call, app.scheduler, alertQuietMs);
    expect(call.utterances().at(-1)).toBe(READBACK);

    // Fresh: the readback read again finished and the guard window passed.
    finishReadback(app);
    await flush(call, app.scheduler, consentGuardMs);
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(0);
    call.press('1');
    await flush(call, app.scheduler);
    expect(call.heard(probeConsentResult('fresh'))).toBe(1);
    expect(call.utterances().slice(-2)).toEqual([probeConsentResult('fresh'), probeGoodbye()]);
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(1);
    expect(call.endReceived()).toBe(true);

    expect(await call.closed).toMatchObject({ code: 1000 });
    await vi.waitFor(() => {
      expect(linesWith(app.capture, 'relay call ended')).toBe(1);
    });
    expectCleanLog(app.capture, [
      'pineapple',
      'marmalade',
      'This is a keypad',
      relayToken,
      DIGIT_CALL_SID,
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);
  });

  it('[T06] a second fresh 1 adds nothing', async () => {
    const app = await scriptedApp();
    const { call } = await toKeypadTest(app);
    finishReadback(app);
    await flush(call, app.scheduler, app.config.timing.consentGuardMs);
    call.press('11');
    await flush(call, app.scheduler);
    expect(call.heard(probeConsentResult('fresh'))).toBe(1);
    expect(call.heard(probeGoodbye())).toBe(1);
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(1);
    expect(
      call.messages().filter((message) => JSON.stringify(message) === '{"type":"end"}'),
    ).toHaveLength(1);
    await call.closed;
  });

  it('[T06] spoken yes consents nothing, before or after the gate armed', async () => {
    const app = await scriptedApp();
    const { call, relayToken } = await toKeypadTest(app);
    const { alertQuietMs, consentGuardMs } = app.config.timing;

    call.say('yes', { partials: ['ye'] });
    await flush(call, app.scheduler, alertQuietMs);
    expect(call.heard(READBACK)).toBe(2);
    finishReadback(app);
    await flush(call, app.scheduler, consentGuardMs);
    for (const text of ['yes', 'send it', 'press one', 'one']) call.say(text);
    await flush(call, app.scheduler, alertQuietMs);

    expect(linesWith(app.capture, CONSENT_LOG)).toBe(0);
    expect(call.heard(probeConsentResult('fresh'))).toBe(0);
    expect(call.endReceived()).toBe(false);
    expect(app.intents.calls).toBe(1);

    // The gate is still armed: a fresh key consents once.
    call.press('1');
    await flush(call, app.scheduler);
    expect(linesWith(app.capture, CONSENT_LOG)).toBe(1);
    expect(call.heard(probeConsentResult('fresh'))).toBe(1);
    await call.closed;
    expectCleanLog(app.capture, ['send it', 'press one', relayToken, DIGIT_CALL_SID]);
  });
});
