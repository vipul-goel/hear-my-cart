import type { FakeScheduler } from '@hear-my-cart/domain/testing';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  joinSeparatedDigits,
  type LineCapture,
} from '@hear-my-cart/server/logging';
import { expect } from 'vitest';

import { createTestApp, type TestApp, type TestAppOptions } from '../../support/harness.js';
import {
  createMockRelayCaller,
  type MockRelayCaller,
  type MockRelayCallerOptions,
  type RelayCall,
} from '../../support/mock-relay-caller/index.js';

/*
 * What the voice integration tests share: a local probe environment with test values built at
 * run time, a way to let the server's fake time move and the socket settle, the log oracles, and
 * the message trace a call leaves in the log.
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

/* ------------------------------------------------------------------------------------------ *
 * The strict keypad check of every log line
 * ------------------------------------------------------------------------------------------ */

/** Every line capture of an app the running test created. */
const watched: LineCapture[] = [];

/** Puts a capture under the strict keypad check that `checkWatchedLogs` runs after each test. */
export function watchLog(capture: LineCapture): void {
  watched.push(capture);
}

/** The captures waiting for the check after the running test. */
export function watchedLogs(): readonly LineCapture[] {
  return [...watched];
}

/** An event or field name that a message may print: letters only. */
const PLAIN_NAME = /^[A-Za-z]{1,40}$/;

/**
 * For the message of a failed log check: the place of a line, its event name and its field names. It
 * gives no value of the line, and no name that holds one of `hidden`.
 */
export function describeLine(line: string, index: number, hidden: readonly string[] = []): string {
  const place = `log line ${String(index)}`;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return `${place} (not JSON)`;
  }
  if (typeof record !== 'object' || record === null) return `${place} (not a record)`;
  const shown = (name: unknown): string =>
    typeof name === 'string' &&
    PLAIN_NAME.test(name) &&
    !hidden.some((value) => name.includes(value))
      ? name
      : '(withheld)';
  const { event } = record as { readonly event?: unknown };
  const fields = Object.keys(record).map(shown).join(', ');
  return `${place} (event ${event === undefined ? 'none' : shown(event)}, fields ${fields})`;
}

/** `describeLine` for every line that fails a check by itself. The check fails without one too. */
function failingLines(
  capture: LineCapture,
  fails: (one: LineCapture) => boolean,
  hidden: readonly string[] = [],
): string {
  const described = capture.lines.flatMap((line, index) => {
    const one = createLineCapture();
    one.destination.write(line);
    return fails(one) ? [describeLine(line, index, hidden)] : [];
  });
  return described.length === 0 ? 'no log line alone' : described.join('; ');
}

/**
 * Fails when any line of the capture holds a keypad character: a digit, `*` or `#`. It reads every
 * line without the logger's own numbers and removes nothing else.
 */
export function expectNoKeypadCharacter(capture: LineCapture): void {
  const text = capture.textWithoutLoggerNumbers();
  const where = KEYPAD_CHARACTER.test(text)
    ? failingLines(capture, (one) => KEYPAD_CHARACTER.test(one.textWithoutLoggerNumbers()))
    : undefined;
  expect(text, where).not.toMatch(KEYPAD_CHARACTER);
}

/** Checks, then forgets, every watched capture. A test file runs this after each test. */
export function checkWatchedLogs(): void {
  for (const capture of watched.splice(0)) expectNoKeypadCharacter(capture);
}

/** The real app on a loopback port, with its log under the strict keypad check. */
export async function voiceTestApp(options: TestAppOptions): Promise<TestApp> {
  const testApp = await createTestApp(options);
  watchLog(testApp.capture);
  return testApp;
}

/**
 * The log oracle: the strict keypad check, no run of four or more digits once separated digits
 * are joined, and none of the given values (the caller's words, the relay token, identifiers, the
 * signing secret). A value of digits alone is looked for in the text without the logger's time,
 * since it can match the time by chance; every other numeric field stays in that text. Every other
 * value is looked for in the raw lines.
 */
export function expectCleanLog(capture: LineCapture, forbidden: readonly string[]): void {
  const rawText = capture.lines.join('');
  // The text without the logger's time is parsed and written again; a line that does not come
  // back the same (a key written twice, for one) would lose a value before the search.
  capture.lines.forEach((line, index) => {
    const unchanged = JSON.stringify(JSON.parse(line)) === line.replace(/\r?\n$/, '');
    expect(unchanged, `log line ${index} is not the same after parsing and writing again`).toBe(
      true,
    );
  });
  const textWithoutTime = capture.textWithoutTime();
  for (const value of forbidden) {
    expect(value.length).toBeGreaterThan(3);
    const digitsOnly = /^\d+$/.test(value);
    const text = digitsOnly ? textWithoutTime : rawText;
    const where = text.includes(value)
      ? failingLines(
          capture,
          (one) => (digitsOnly ? one.textWithoutTime() : one.lines.join('')).includes(value),
          forbidden,
        )
      : undefined;
    expect(text, where).not.toContain(value);
  }
  const joinedIn = (lines: LineCapture): string =>
    joinSeparatedDigits(lines.textWithoutOwnedNumbers());
  const joined = joinedIn(capture);
  const where = /\d{4,}/.test(joined)
    ? failingLines(capture, (one) => /\d{4,}/.test(joinedIn(one)), forbidden)
    : undefined;
  expect(joined, where).not.toMatch(/\d{4,}/);
  expectNoKeypadCharacter(capture);
}

/* ------------------------------------------------------------------------------------------ *
 * The message trace
 * ------------------------------------------------------------------------------------------ */

/**
 * The names of the two info events the trace tests send. Each reaches the log only as the `name`
 * of its own trace line.
 */
export const TRACE_INFO_NAMES = ['agentSpeaking', 'speakerEvent'] as const;

/** Values the trace tests send inside messages. None may reach the log. */
export const TRACE_VALUES = [
  'This is a keypad',
  'The sample bill',
  'synthetic platform fault',
  'xylophone',
] as const;

/**
 * Sends, after the question, the messages of a trace test: a key, an interrupt, two info messages
 * with different fields inside `value`, one message of a type the server does not know, and one
 * platform error.
 */
export function sendTraceMessages(call: RelayCall, key: string): void {
  call.press(key);
  call.interrupt('This is a keypad');
  call.sendInfo({
    name: TRACE_INFO_NAMES[0],
    value: { utteranceId: '4815162342', speaking: true },
  });
  call.sendInfo({
    name: TRACE_INFO_NAMES[1],
    value: {
      playedTokens: 'The sample bill 4815',
      sequence: 4815,
      final: false,
      note: 'xylophone',
    },
  });
  call.sendFrame({ type: 'tokensPlayed', played: 'The sample bill 4815' });
  call.platformError('synthetic platform fault 4815');
}

/**
 * The trace lines `sendTraceMessages` leaves after the line of a final prompt, as
 * `traceLines` gives them.
 */
export function expectedTrace(call: string): Record<string, unknown>[] {
  const line = (fields: Record<string, unknown>): Record<string, unknown> => ({
    call,
    event: 'relayMessage',
    ...fields,
  });
  return [
    line({
      relayType: 'prompt',
      part: 'final',
      // The platform said nothing of the turn.
      turnState: 'none',
      fieldNames: ['lang', 'last', 'type', 'voicePrompt'],
    }),
    line({ relayType: 'dtmf', fieldNames: ['digit', 'type'] }),
    line({
      relayType: 'interrupt',
      fieldNames: ['durationUntilInterruptMs', 'type', 'utteranceUntilInterrupt'],
    }),
    line({
      relayType: 'info',
      name: TRACE_INFO_NAMES[0],
      // Its value is neither `on` nor `off`.
      speaking: 'other',
      fieldNames: ['name', 'type', 'value'],
      valueFieldNames: ['speaking', 'utteranceId'],
    }),
    line({
      relayType: 'info',
      name: TRACE_INFO_NAMES[1],
      fieldNames: ['name', 'type', 'value'],
      valueFieldNames: ['final', 'note', 'playedTokens', 'sequence'],
    }),
    line({ relayType: 'observed', reportedType: 'tokensPlayed', fieldNames: ['played', 'type'] }),
    line({ relayType: 'error', fieldNames: ['description', 'type'] }),
  ];
}

/** The call handle the log gives the one connected call of an app. */
export function connectedHandle(capture: LineCapture): string {
  const handles = capture
    .records()
    .filter((record) => record.msg === 'relay call connected')
    .map((record) => record.call);
  expect(handles).toHaveLength(1);
  const [handle] = handles;
  if (typeof handle !== 'string') throw new Error('the connected call has no handle');
  return handle;
}

/** A record without the logger's level and time and without its message. */
function withoutLoggerFields(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...record };
  delete copy.level;
  delete copy.time;
  delete copy.msg;
  return copy;
}

/**
 * Every line about a relay message received, in log order. Each must carry the logger's numeric
 * time, and the times never go back; the lines come without level, time and message.
 */
export function traceLines(capture: LineCapture): Record<string, unknown>[] {
  const records = capture.records().filter((record) => record.msg === 'relay message received');
  let previous = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    expect(typeof record.time).toBe('number');
    const time = record.time as number;
    expect(time).toBeGreaterThanOrEqual(previous);
    previous = time;
  }
  return records.map(withoutLoggerFields);
}

/** Every line with this message, in log order, without level, time and message. */
export function linesOf(capture: LineCapture, message: string): Record<string, unknown>[] {
  return capture
    .records()
    .filter((record) => record.msg === message)
    .map(withoutLoggerFields);
}

/** The lines about one relay message that may carry the name of an `info` event. */
const LINES_WITH_INFO_NAME: readonly string[] = ['relay message received', 'relay socket refused'];

/**
 * Fails when any of `names` appears in the log other than as the `name` of a line about an `info`
 * message: its trace line, or the refusal line of a first message. That `name` is the one value of
 * a relay message the log may hold.
 */
export function expectInfoNamesOnlyUnderName(capture: LineCapture, names: readonly string[]): void {
  const text = capture
    .records()
    .map((record) => {
      const copy: Record<string, unknown> = { ...record };
      const message = typeof record.msg === 'string' ? record.msg : '';
      if (LINES_WITH_INFO_NAME.includes(message) && record.relayType === 'info') delete copy.name;
      return JSON.stringify(copy);
    })
    .join('\n');
  for (const name of names) {
    expect(name.length).toBeGreaterThan(3);
    expect(text).not.toContain(name);
  }
}

/**
 * Checks the line of every utterance the call received: one `speechSent` line each, in order,
 * with the call, an id of its own, the priority and whether it is the gate's, and nothing else.
 * `isGateSpeech` says which of the heard utterances are the gate's.
 */
export function expectSpeechTrace(
  capture: LineCapture,
  call: RelayCall,
  handle: string,
  isGateSpeech: (utterance: string) => boolean,
): void {
  const sent = capture.records().filter((record) => record.event === 'speechSent');
  const heard = call.utterances();
  expect(sent).toHaveLength(heard.length);
  for (const record of sent) {
    expect(record.msg).toBe('speech was sent');
    const fields = withoutLoggerFields(record);
    expect(Object.keys(fields).sort()).toEqual(['call', 'event', 'gate', 'priority', 'sentId']);
    expect(fields.call).toBe(handle);
    expect(typeof fields.sentId).toBe('string');
    expect(typeof fields.priority).toBe('string');
  }
  expect(new Set(sent.map((record) => record.sentId)).size).toBe(sent.length);
  const marks = sent.map((record) => record.gate);
  expect(marks).toEqual(heard.map(isGateSpeech));
  expect(marks).toContain(true);
  expect(marks).toContain(false);
}
