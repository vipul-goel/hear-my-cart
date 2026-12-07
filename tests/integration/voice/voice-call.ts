import type { FakeScheduler } from '@hear-my-cart/domain/testing';
import { joinSeparatedDigits, type LineCapture } from '@hear-my-cart/server/logging';
import { expect } from 'vitest';

import {
  createMockRelayCaller,
  type MockRelayCaller,
  type MockRelayCallerOptions,
  type RelayCall,
} from '../../support/mock-relay-caller/index.js';

/*
 * What the voice integration tests share: a local probe environment with test values built at
 * run time, a way to let the server's fake time move and the socket settle, and the log oracle.
 */

export const PUBLIC_BASE_URL = 'https://example.com';
export const RELAY_URL = 'wss://example.com/voice/relay';
export const STATUS_URL = 'https://example.com/voice/status';

/** The local test values, built at run time. */
export const LOCAL_VALUES = {
  accountSid: 'AC' + 'd'.repeat(32),
  signingSecret: 'w'.repeat(40),
} as const;

/** A call identifier with digits in it, so that a leak would show up as a run of digits. */
export const DIGIT_CALL_SID = 'CA' + '0123456789abcdef'.repeat(2);

/** A local environment with the public URL, the account, the signing secret and a voice flow. */
export function localVoiceEnv(
  voiceFlow: 'probe' | 'full' | null = 'probe',
): Record<string, string> {
  return {
    PUBLIC_BASE_URL,
    TWILIO_ACCOUNT_SID: LOCAL_VALUES.accountSid,
    TWILIO_AUTH_TOKEN: LOCAL_VALUES.signingSecret,
    ...(voiceFlow === null ? {} : { VOICE_FLOW: voiceFlow }),
  };
}

const callers = new Set<MockRelayCaller>();

/** A mock caller for a test server; `closeCallers` closes every one of them. */
export function callerFor(
  target: string,
  values: { readonly accountSid: string; readonly signingSecret: string },
  extra: Partial<MockRelayCallerOptions> = {},
): MockRelayCaller {
  const caller = createMockRelayCaller({
    target,
    publicBaseUrl: PUBLIC_BASE_URL,
    accountSid: values.accountSid,
    signingSecret: values.signingSecret,
    ...extra,
  });
  callers.add(caller);
  return caller;
}

export function closeCallers(): void {
  for (const caller of callers) caller.close();
  callers.clear();
}

/**
 * Waits until the server has handled everything the call sent, lets due timers and pending model
 * answers run, moves the server's time on by `ms`, and waits until everything the server sent has
 * arrived.
 */
export async function flush(call: RelayCall, scheduler: FakeScheduler, ms = 0): Promise<void> {
  await call.sync();
  await scheduler.advanceByAsync(0);
  if (ms > 0) await scheduler.advanceByAsync(ms);
  await call.sync();
}

/** How many log lines have this message. */
export function linesWith(capture: LineCapture, message: string): number {
  return capture.records().filter((record) => record.msg === message).length;
}

/**
 * The log oracle: no run of four or more digits once separated digits are joined, and none of the
 * given values (the caller's words, the relay token, identifiers, the signing secret).
 */
export function expectCleanLog(capture: LineCapture, forbidden: readonly string[]): void {
  const text = capture.lines.join('');
  for (const value of forbidden) {
    expect(value.length).toBeGreaterThan(3);
    expect(text).not.toContain(value);
  }
  expect(joinSeparatedDigits(capture.textWithoutOwnedNumbers())).not.toMatch(/\d{4,}/);
}
