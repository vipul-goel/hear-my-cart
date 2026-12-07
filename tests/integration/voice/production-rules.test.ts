import {
  probeConsentReadback,
  probeGreeting,
  probeNotUnderstood,
} from '@hear-my-cart/server/voice/templates';
import { INTENT_FAILURES } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { closeAllTestApps, type TestApp } from '../../support/harness.js';
import { isNetworkBlockInstalled } from '../../support/network.js';
import {
  HandshakeRefusedError,
  type MockRelayCaller,
  type RelayCall,
  type WebhookOptions,
} from '../../support/mock-relay-caller/index.js';
import {
  DIGIT_CALL_SID,
  RELAY_URL,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  expectCleanLog,
  flush,
  linesWith,
  voiceTestApp,
} from './voice-call.js';

/*
 * The probe follows every production rule: the real app in production mode with the voice flow
 * set to `probe`, reached only through the mock relay caller. The live intent provider is
 * configured; tests cannot reach the network, so its question fails as one of the typed failures.
 */

const PRODUCTION = {
  accountSid: PRODUCTION_VALUES.accountSid,
  signingSecret: PRODUCTION_VALUES.authToken,
} as const;
const OTHER_ACCOUNT = 'AC' + 'e'.repeat(32);
const OTHER_SECRET = 'v'.repeat(40);

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

async function productionProbe(): Promise<TestApp> {
  const testApp = await voiceTestApp({ env: { ...productionSource(), VOICE_FLOW: 'probe' } });
  expect(testApp.config.mode).toBe('production');
  expect(testApp.config.voiceFlow).toBe('probe');
  return testApp;
}

/** The reasons of every refused relay socket, in order. */
function refusals(testApp: TestApp): unknown[] {
  return testApp.capture
    .records()
    .filter((record) => record.msg === 'relay socket refused')
    .map((record) => record.reason);
}

/** Dials and connects a correctly signed call, and hears the greeting. */
async function connected(
  testApp: TestApp,
  caller: MockRelayCaller,
): Promise<{ readonly call: RelayCall; readonly relayToken: string }> {
  const answer = await caller.dial();
  const relayToken = answer.twiml?.relayToken;
  if (relayToken === undefined || relayToken === null) throw new Error('expected a relay token');
  const call = await caller.connect();
  await flush(call, testApp.scheduler);
  expect(call.utterances()).toEqual([probeGreeting()]);
  return { call, relayToken };
}

describe('[T15] the probe in production refuses unsigned or mis-signed webhooks', () => {
  const refused: readonly [string, (origin: string) => WebhookOptions][] = [
    ['a missing signature', () => ({ signature: { kind: 'omit' } })],
    ['a wrong signature', () => ({ signature: { kind: 'value', value: 'x'.repeat(28) } })],
    [
      'a signature made with another secret',
      () => ({
        signature: { kind: 'secret', secret: OTHER_SECRET },
      }),
    ],
    [
      'a field changed after signing',
      () => ({ changeAfterSigning: { CallStatus: 'in-progress' } }),
    ],
    ['a field added after signing', () => ({ changeAfterSigning: { Extra: 'added' } })],
    [
      'a signature over the address the test connects to',
      (origin) => ({
        signature: { kind: 'url', url: `${origin}/voice/incoming` },
      }),
    ],
    ['a repeated signature header', () => ({ signature: { kind: 'repeat' } })],
    ['a repeated form field', () => ({ repeatField: 'CallSid' })],
    ['another account', () => ({ accountSid: OTHER_ACCOUNT })],
  ];

  it.each(refused)(
    '[T15] an incoming-call webhook with %s gets 403 and no TwiML',
    async (_name, options) => {
      const testApp = await productionProbe();
      const caller = callerFor(testApp.origin, PRODUCTION);
      const answer = await caller.dial(options(testApp.origin));
      expect(answer.status).toBe(403);
      expect(answer.body).toBe('');
      expect(answer.twiml).toBeNull();
      expect(answer.contentType).not.toMatch(/xml/);
      expectCleanLog(testApp.capture, [PRODUCTION.accountSid, PRODUCTION.signingSecret]);
    },
  );

  it('[T15] a status webhook with a missing or wrong signature gets 403', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION);
    for (const signature of [
      { kind: 'omit' },
      { kind: 'secret', secret: OTHER_SECRET },
      { kind: 'url', url: `${testApp.origin}/voice/status` },
    ] as const) {
      const answer = await caller.postStatus({ SessionStatus: 'ended' }, { signature });
      expect(answer.status).toBe(403);
      expect(answer.body).toBe('');
    }
  });
});

describe('[T15] the probe in production refuses bad socket handshakes and claims', () => {
  it('[T15] a handshake with a missing, wrong or repeated signature gets 403 and no socket', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION);
    const answer = await caller.dial();
    expect(answer.twiml?.relayUrl).toBe(RELAY_URL);
    for (const signature of [
      { kind: 'omit' },
      { kind: 'value', value: 'x'.repeat(28) },
      { kind: 'secret', secret: OTHER_SECRET },
      { kind: 'url', url: `${testApp.origin.replace(/^http/, 'ws')}/voice/relay` },
      { kind: 'repeat' },
    ] as const) {
      const attempt = caller.connect({ signature });
      await expect(attempt).rejects.toBeInstanceOf(HandshakeRefusedError);
      await expect(attempt).rejects.toMatchObject({ status: 403 });
    }
    expect(linesWith(testApp.capture, 'relay call connected')).toBe(0);
    expect(linesWith(testApp.capture, 'relay handshake refused')).toBe(5);

    // The call is still waiting for its socket: a correctly signed one connects.
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    expect(call.utterances()).toEqual([probeGreeting()]);
  });

  it('[T15] a setup naming another account closes with 1008', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION);
    await caller.dial();
    const call = await caller.connect({ accountSid: OTHER_ACCOUNT });
    expect(await call.closed).toEqual({ code: 1008, reason: 'policy violation' });
    expect(call.utterances()).toEqual([]);
    expect(refusals(testApp)).toEqual(['wrong-account']);
  });

  it('[T15] a setup with another relay token closes with 1008', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION);
    await caller.dial();
    for (const relayToken of ['z'.repeat(43), null]) {
      const call = await caller.connect({ relayToken });
      expect(await call.closed).toEqual({ code: 1008, reason: 'policy violation' });
      expect(call.utterances()).toEqual([]);
    }
    expect(linesWith(testApp.capture, 'relay call connected')).toBe(0);
    expect(refusals(testApp)).toEqual(['token-mismatch', 'token-mismatch']);
  });

  it('[T15] a second socket for a connected call is refused', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION);
    const { call } = await connected(testApp, caller);
    const second = await caller.connect();
    expect(await second.closed).toEqual({ code: 1008, reason: 'policy violation' });
    expect(second.utterances()).toEqual([]);
    expect(call.closeInfo()).toBeNull();
    expect(linesWith(testApp.capture, 'relay call connected')).toBe(1);
    expect(refusals(testApp)).toHaveLength(1);
  });

  it('[T15] a signed status callback that reports the session ended closes the socket and tears the call down once', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION, { callSid: DIGIT_CALL_SID });
    const { call, relayToken } = await connected(testApp, caller);
    const answer = await caller.postStatus({ SessionStatus: 'ended' });
    expect(answer.status).toBe(200);
    expect(answer.body).toContain('<Hangup/>');
    expect(await call.closed).toEqual({ code: 1000, reason: 'call ended' });
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });
    const again = await caller.postStatus({ SessionStatus: 'ended' });
    expect(again.status).toBe(200);
    expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    expect(
      testApp.capture.records().filter((record) => record.event === 'callSessionEnded'),
    ).toHaveLength(1);
    expectCleanLog(testApp.capture, [
      relayToken,
      DIGIT_CALL_SID,
      PRODUCTION.accountSid,
      PRODUCTION.signingSecret,
    ]);
  });
});

describe('[T15] the probe in production serves a correctly signed call', () => {
  it('[T15] the plugin list has no development tools and development paths are not served', async () => {
    const testApp = await productionProbe();
    expect(testApp.app.plugins).toContain('voice');
    expect(testApp.app.plugins).not.toContain('dev');
    for (const path of ['/dev', '/dev/caller']) {
      const response = await fetch(`${testApp.origin}${path}`);
      await response.arrayBuffer();
      expect(response.status).toBe(404);
    }
  });

  it('[T15] a correctly signed call hears the greeting, a not-understood line for its question, and the total', async () => {
    const testApp = await productionProbe();
    const caller = callerFor(testApp.origin, PRODUCTION, { callSid: DIGIT_CALL_SID });
    const { call, relayToken } = await connected(testApp, caller);
    call.say('what is the total for the pineapple marmalade');
    await call.sync();
    // The live provider's request fails at the network block; wait for its outcome.
    await vi.waitFor(() => {
      expect(testApp.capture.records().some((record) => record.event === 'probeModelOutcome')).toBe(
        true,
      );
    });
    await flush(call, testApp.scheduler);
    const [, notUnderstood, total, readback] = call.utterances();
    // The failure is the network block's: no request can have reached the provider.
    expect(isNetworkBlockInstalled()).toBe(true);
    expect(INTENT_FAILURES.map((failure) => probeNotUnderstood(failure))).toContain(notUnderstood);
    expect(total).toContain('one thousand one hundred forty rupees');
    expect(readback).toBe(probeConsentReadback());

    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });
    expectCleanLog(testApp.capture, [
      'pineapple',
      'marmalade',
      relayToken,
      DIGIT_CALL_SID,
      PRODUCTION.accountSid,
      PRODUCTION.signingSecret,
      PRODUCTION_VALUES.apiKey,
    ]);
  });
});
