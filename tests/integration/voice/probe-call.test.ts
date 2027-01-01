import {
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeUnderstood,
  sessionPrompts,
  welcome,
} from '@hear-my-cart/server/voice/templates';
import { REPLAY_HOLD_LIMIT_MS } from '@hear-my-cart/server/voice/session';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeAllTestApps } from '../../support/harness.js';
import { DEMO_READ } from '../solo/helpers/words.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  RELAY_URL,
  STATUS_URL,
  TRACE_INFO_NAMES,
  TRACE_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  connectedHandle,
  expectCleanLog,
  expectInfoNamesOnlyUnderName,
  expectNoKeypadCharacter,
  expectSpeechTrace,
  expectedTrace,
  flush,
  linesWith,
  localVoiceEnv,
  sendTraceMessages,
  traceLines,
  voiceTestApp,
  watchedLogs,
} from './voice-call.js';

/*
 * The probe call through the real app, its signed webhook, its TwiML and its signed relay socket,
 * driven by the mock relay caller. Local mode, the fake intent provider and the fail-closed
 * playback tracker: the consent gate never arms, so a key always gets the uncertain line.
 */

const READBACK = probeConsentReadback();
const UNCERTAIN = sessionPrompts.consentUncertain();
const TOTAL_WORDS = 'one thousand one hundred forty rupees';
/** How long the keypad test waits for its key, and how long a request waits for its answer. */
const TEST_LIFE_MS = 120_000;
const REQUEST_LIFE_MS = 45_000;
/**
 * By then a caller who stays quiet has heard every item of a demo, and the total. The time that the
 * whole welcome takes counts too: the 1 comes straight after it.
 */
const SCANNED_BY_MS = 90_000;

/*
 * What 1 at the welcome says as it starts a solo demo, and what 9 says there with no request sent.
 * They are the conversation's own words, from apps/server/src/voice/dialog/controller/words.ts,
 * which the server package does not export, so they are written out here.
 */
const SOLO_STARTED = 'This is a solo demo, and the cashier is simulated.';
const NOTHING_WAITING = 'Nothing is waiting for the simulated cashier.';
// Written out in the same way: the prompt with which 2 at the welcome opens the code entry, and the
// line for speech there that holds no code (apps/server/src/voice/templates/pairing/index.ts).
const CODE_PROMPT = 'Please say the six-digit code from the cashier.';
const SPEECH_IN_CODE_ENTRY = `I did not catch that. ${CODE_PROMPT}`;
// Written out in the same way: the fixed prompt for speech at the welcome that chooses nothing
// (apps/server/src/voice/dialog/welcome/words.ts), and the prompt for a key with no action at
// the welcome, where 0 repeats the choices (apps/server/src/voice/dialog/controller/words.ts).
const SPEECH_AT_WELCOME =
  'Please say demo to try the demo, or code if you have a code from the cashier.';
const WELCOME_NO_ACTION = 'That key does nothing here. Press 0 to hear the choices again.';

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

describe('[F10] the probe call through the real app', () => {
  it('[F10] the TwiML names the secure socket of the public origin, the status action and a relay token', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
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
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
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
  it('[T06] a 1 gets the uncertain line and the readback again, nothing consents, and the test expires after 120 seconds and not after 45', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const answer = await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    call.say('what is the total');
    await flush(call, testApp.scheduler);
    expect(call.heard(new RegExp(TOTAL_WORDS))).toBe(1);
    expect(call.utterances().at(-1)).toBe(READBACK);
    const askedAt = testApp.scheduler.now();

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

    // The time counts from the first reading. That of a request, 45 seconds, does not end this one,
    // and neither does the last millisecond before its own time.
    const until = (ms: number): number => askedAt + ms - testApp.scheduler.now();
    for (const ms of [REQUEST_LIFE_MS + 1_000, TEST_LIFE_MS - 1]) {
      await flush(call, testApp.scheduler, until(ms));
      expect(call.heard(probeConsentResult('expired')), `after ${String(ms)} ms`).toBe(0);
      expect(call.endReceived()).toBe(false);
    }
    await flush(call, testApp.scheduler, until(TEST_LIFE_MS));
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
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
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
    expectCleanLog(testApp.capture, ['The sample bill', LOCAL_VALUES.accountSid]);
    // The event's name is on its trace line only: never on a shape line.
    expectInfoNamesOnlyUnderName(testApp.capture, ['agentSpeaking']);
  });
});

describe('[T15] the message trace of a probe call through the real app', () => {
  it('[T15] each relay message leaves one line with its type and field names in arrival order, and each utterance one line, with no value but the name of an info event', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const answer = await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    call.say('what is the total for the pineapple marmalade');
    await flush(call, testApp.scheduler);
    expect(call.utterances().at(-1)).toBe(READBACK);

    sendTraceMessages(call, '4');
    await flush(
      call,
      testApp.scheduler,
      Math.max(REPLAY_HOLD_LIMIT_MS, testApp.config.timing.alertQuietMs),
    );
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });

    const handle = connectedHandle(testApp.capture);
    expect(traceLines(testApp.capture)).toEqual(expectedTrace(handle));
    expectSpeechTrace(
      testApp.capture,
      call,
      handle,
      (utterance) => utterance === READBACK || utterance === UNCERTAIN,
    );
    expectCleanLog(testApp.capture, [
      'pineapple',
      'marmalade',
      ...TRACE_VALUES,
      answer.twiml?.relayToken ?? 'missing token',
      DIGIT_CALL_SID,
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);
    expectInfoNamesOnlyUnderName(testApp.capture, TRACE_INFO_NAMES);
  });

  it('[T15] a call when the full conversation is configured leaves a trace line for a key', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect({ closeOnEnd: false });
    call.press('4');
    await flush(call, testApp.scheduler);
    expect(call.utterances()).toEqual([welcome(), WELCOME_NO_ACTION]);
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });
    const handle = connectedHandle(testApp.capture);
    expect(traceLines(testApp.capture)).toEqual([
      { call: handle, event: 'relayMessage', relayType: 'dtmf', fieldNames: ['digit', 'type'] },
    ]);
    expectCleanLog(testApp.capture, [LOCAL_VALUES.accountSid, LOCAL_VALUES.signingSecret]);
  });
});

describe('[T15] the strict keypad check of the app log', () => {
  it('[T15] the check after each test fails on one key logged through the app’s logger', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect();
    call.press('1');
    await flush(call, testApp.scheduler);
    expectNoKeypadCharacter(testApp.capture);

    testApp.app.fastify.log.info({ pressed: '4' }, 'a key was pressed');
    expect(testApp.capture.lines.join('')).toContain('"pressed":"4"');
    expect(() => {
      expectNoKeypadCharacter(testApp.capture);
    }).toThrow();
    expect(() => {
      expectCleanLog(testApp.capture, []);
    }).toThrow();
    // The routine run after each test throws on it as well. It has now taken every capture of
    // this test, so the run after this test finds nothing left to check.
    expect(watchedLogs()).toEqual([testApp.capture]);
    expect(() => {
      checkWatchedLogs();
    }).toThrow();
    expect(watchedLogs()).toEqual([]);
  });
});

describe('[F10] a call when the full conversation is configured', () => {
  it.each([
    ['unset', null],
    ['full', 'full'],
  ] as const)(
    '[F10] with the voice flow %s the call runs the conversation: speech at the welcome gets the fixed prompt; 2 opens the code entry with its prompt, speech there gets its fixed line, and the call goes on',
    async (_name, voiceFlow) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv(voiceFlow) });
      expect(testApp.config.voiceFlow).toBe('full');
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect({ closeOnEnd: false });
      call.say('what is the total');
      await flush(call, testApp.scheduler);
      call.press('2');
      call.say('yes');
      await flush(call, testApp.scheduler, REQUEST_LIFE_MS);
      expect(call.utterances()).toEqual([
        welcome(),
        SPEECH_AT_WELCOME,
        CODE_PROMPT,
        SPEECH_IN_CODE_ENTRY,
      ]);
      expect(call.endReceived()).toBe(false);
      expect(call.closeInfo()).toBeNull();
      expect(linesWith(testApp.capture, 'intent proposal')).toBe(0);
      expect(linesWith(testApp.capture, 'a confirmation ended without consent')).toBe(0);
      expect(linesWith(testApp.capture, 'consent was given')).toBe(0);
      call.hangUp();
      await call.closed;
    },
  );

  it.each([
    ['unset', null],
    ['full', 'full'],
  ] as const)(
    '[F10] with the voice flow %s 1 at the welcome starts a solo demo: its start line is said, the items are scanned and each is read out, with the total after them, 3 gives the total, 9 says that nothing is waiting, and 8 marks the checkout ready and gives the total again',
    async (_name, voiceFlow) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv(voiceFlow) });
      expect(testApp.config.voiceFlow).toBe('full');
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect({ closeOnEnd: false });
      await flush(call, testApp.scheduler);
      call.press('1');
      // The simulated cashier scans the items one by one while the caller is quiet.
      await flush(call, testApp.scheduler);
      await flush(call, testApp.scheduler, SCANNED_BY_MS);
      for (const key of ['3', '9', '8']) {
        call.press(key);
        await flush(call, testApp.scheduler);
      }
      expect(call.utterances()).toEqual([
        welcome(),
        SOLO_STARTED,
        ...DEMO_READ,
        `Your current total is ${TOTAL_WORDS}.`,
        NOTHING_WAITING,
        `Your basket is marked ready for checkout. Four different items are on your bill, five units in all. Your current total is ${TOTAL_WORDS}. Shall I read every item?`,
      ]);
      expect(call.endReceived()).toBe(false);
      expect(call.closeInfo()).toBeNull();
      expect(linesWith(testApp.capture, 'consent was given')).toBe(0);
      call.hangUp();
      await call.closed;
    },
  );
});
