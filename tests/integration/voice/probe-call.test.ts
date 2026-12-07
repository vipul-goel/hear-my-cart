import {
  fullFlowUnavailable,
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeUnderstood,
  sessionPrompts,
} from '@hear-my-cart/server/voice/templates';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeAllTestApps, createTestApp } from '../../support/harness.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  RELAY_URL,
  STATUS_URL,
  callerFor,
  closeCallers,
  expectCleanLog,
  flush,
  linesWith,
  localVoiceEnv,
} from './voice-call.js';

/*
 * The probe call through the real app, its signed webhook, its TwiML and its signed relay socket,
 * driven by the mock relay caller. Local mode, the fake intent provider and the fail-closed
 * playback tracker: the consent gate never arms, so a key always gets the uncertain line.
 */

const READBACK = probeConsentReadback();
const UNCERTAIN = sessionPrompts.consentUncertain();
const TOTAL_WORDS = 'one thousand one hundred forty rupees';
const DRAFT_LIFE_MS = 45_000;

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
});

describe('[F10] the probe call through the real app', () => {
  it('[F10] the TwiML names the secure socket of the public origin, the status action and a relay token', async () => {
    const testApp = await createTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    const answer = await caller.dial();
    expect(answer.status).toBe(200);
    expect(answer.contentType).toMatch(/^text\/xml/);
    expect(answer.twiml?.relayUrl).toBe(RELAY_URL);
    expect(answer.twiml?.actionUrl).toBe(STATUS_URL);
    expect(answer.twiml?.relayToken).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(answer.twiml?.attributes.dtmfDetection).toBe('true');
  });

  it('[F10] the caller hears the greeting, the understood line and the spoken total', async () => {
    const testApp = await createTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const answer = await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    expect(call.utterances()).toEqual([probeGreeting()]);

    call.say('what is the total for the pineapple marmalade', {
      partials: ['what is', 'what is the total'],
    });
    await flush(call, testApp.scheduler);
    const [, understood, total, readback] = call.utterances();
    expect(understood).toBe(probeUnderstood('query'));
    expect(total).toContain(TOTAL_WORDS);
    expect(readback).toBe(READBACK);
    await call.waitForUtterance(new RegExp(TOTAL_WORDS));

    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });
    expectCleanLog(testApp.capture, [
      'pineapple',
      'marmalade',
      answer.twiml?.relayToken ?? 'missing token',
      DIGIT_CALL_SID,
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);
  });
});

describe('[T06] the probe keypad test through the real app with the fail-closed tracker', () => {
  it('[T06] a 1 gets the uncertain line and the readback again, nothing consents, and the test expires after 45 seconds', async () => {
    const testApp = await createTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const answer = await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    call.say('what is the total');
    await flush(call, testApp.scheduler);
    expect(call.heard(new RegExp(TOTAL_WORDS))).toBe(1);
    expect(call.utterances().at(-1)).toBe(READBACK);

    call.press('1');
    await flush(call, testApp.scheduler);
    expect(call.utterances().slice(-2)).toEqual([UNCERTAIN, READBACK]);

    // A recognisable run of keys and recognisable words, for the log oracle below.
    call.press('4815');
    call.say('yes send it press one');
    await flush(call, testApp.scheduler, testApp.config.timing.alertQuietMs);
    call.press('1');
    await flush(call, testApp.scheduler);
    expect(call.utterances().slice(-2)).toEqual([UNCERTAIN, READBACK]);
    expect(linesWith(testApp.capture, 'consent was given')).toBe(0);
    expect(call.heard(probeConsentResult('fresh'))).toBe(0);

    await flush(call, testApp.scheduler, DRAFT_LIFE_MS);
    expect(call.utterances().slice(-2)).toEqual([probeConsentResult('expired'), probeGoodbye()]);
    expect(call.endReceived()).toBe(true);
    expect(call.messages().at(-1)).toEqual({ type: 'end' });
    expect(await call.closed).toMatchObject({ code: 1000 });

    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });
    expect(
      testApp.capture.records().filter((record) => record.event === 'callSessionEnded'),
    ).toHaveLength(1);
    expect(linesWith(testApp.capture, 'consent was given')).toBe(0);
    expectCleanLog(testApp.capture, [
      'send it',
      'press one',
      answer.twiml?.relayToken ?? 'missing token',
      DIGIT_CALL_SID,
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);
  });

  it('[T15] the shapes of event messages are logged as names only when the call ends', async () => {
    const testApp = await createTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    call.sendInfo();
    call.sendInfo({ name: 'agentSpeaking', value: { utteranceId: '4815162342' } });
    call.sendFrame({ type: 'tokensPlayed', played: 'The sample bill 4815' });
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'probe event shape')).toBe(2);
    });
    // Each distinct shape once: both info messages have the same field names.
    const shapes = testApp.capture
      .records()
      .filter((record) => record.msg === 'probe event shape')
      .map((record) => [record.reportedType, record.fieldNames]);
    expect(shapes).toEqual([
      [null, ['name', 'value']],
      ['tokensPlayed', ['played', 'type']],
    ]);
    expectCleanLog(testApp.capture, ['The sample bill', 'agentSpeaking', LOCAL_VALUES.accountSid]);
  });
});

describe('[F10] a call when the full conversation is configured', () => {
  it.each([
    ['unset', null],
    ['full', 'full'],
  ] as const)(
    '[F10] with the voice flow %s the caller hears that it is not available and the call ends',
    async (_name, voiceFlow) => {
      const testApp = await createTestApp({ env: localVoiceEnv(voiceFlow) });
      expect(testApp.config.voiceFlow).toBe('full');
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect({ closeOnEnd: false });
      call.press('1');
      call.say('what is the total');
      await flush(call, testApp.scheduler);
      call.press('12');
      call.say('yes');
      await flush(call, testApp.scheduler, DRAFT_LIFE_MS);
      expect(call.utterances()).toEqual([fullFlowUnavailable()]);
      expect(call.messages().at(-1)).toEqual({ type: 'end' });
      expect(linesWith(testApp.capture, 'intent proposal')).toBe(0);
      expect(linesWith(testApp.capture, 'a confirmation ended without consent')).toBe(0);
      expect(linesWith(testApp.capture, 'consent was given')).toBe(0);
      call.hangUp();
      await call.closed;
    },
  );
});
