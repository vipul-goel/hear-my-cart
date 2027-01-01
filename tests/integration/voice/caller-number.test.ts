import {
  REDACTED,
  TRUNCATED,
  WITHHELD_LINE,
  createLineCapture,
  type AppLogger,
} from '@hear-my-cart/server/logging';
import { registerServicesOf } from '@hear-my-cart/server/register';
import { welcome } from '@hear-my-cart/server/voice/templates';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { apartFromTheReading } from '../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { closeAllTestApps, type TestApp } from '../../support/harness.js';
import {
  TEST_NUMBER,
  type DialAnswer,
  type MockRelayCaller,
  type RelayCall,
} from '../../support/mock-relay-caller/index.js';
import { HOW_TO_CHANGE } from '../staffed/helpers/words.js';
import { KEY_PART_LENGTH, keyFormsOf } from '../staffed/pairing/staffed-call.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  connectedHandle,
  expectCleanLog,
  flush,
  linesWith,
  localVoiceEnv,
  voiceTestApp,
} from './voice-call.js';

/*
 * The caller's number in whole calls through the real app (docs/TEST_PLAN.md T15, docs/FEATURES.md
 * on pairing codes). The number comes from the From field of the signed incoming-call webhook and
 * serves one purpose: the keyed hash that keys the pairing attempt limit. Neither the number nor
 * its key is ever logged, spoken or sent on. A call whose From holds no number is served like any
 * other call.
 */

/** A caller number from the range kept for examples, so it reaches no one. */
const CALLER_NUMBER = '+14155550123';
/** A second caller number from the same range. */
const OTHER_CALLER_NUMBER = '+14155550187';
/** A second call identifier with digits in it. */
const OTHER_DIGIT_CALL_SID = 'CA' + 'fedcba9876543210'.repeat(2);

/** What the caller says at the welcome: recognisable words, so a transcript in the log would show. */
const SPOKEN = 'what is the total for the pineapple marmalade';
const SPOKEN_WORDS = ['pineapple', 'marmalade'] as const;

const PRODUCTION = {
  accountSid: PRODUCTION_VALUES.accountSid,
  signingSecret: PRODUCTION_VALUES.authToken,
} as const;

/** How a whole call ends: the number's status callback, or the relay socket closing. */
type CallEnd = 'status callback' | 'socket closing';
const CALL_ENDS: readonly CallEnd[] = ['status callback', 'socket closing'];

/** What the caller chooses at the welcome: 2 for a staffed checkout, or 1 for a solo demo. */
type CallPath = 'staffed' | 'solo';
const CALL_PATHS: readonly CallPath[] = ['staffed', 'solo'];

/*
 * Words that show where a call is. The prompt of the code entry is the conversation's own, from
 * apps/server/src/voice/templates/pairing/index.ts, which the server package does not export, so it
 * is written out here. Only a call with a bill is told a total, and this is the sample bill's.
 */
const CODE_PROMPT = 'Please say the six-digit code from the cashier.';
const TOTAL_WORDS = 'one thousand one hundred forty rupees';
/**
 * By then the simulated cashier of a demo has scanned every item for a caller who stays quiet, and each
 * was read out, with the total. What was said at the welcome counts too: the 1 comes straight after it.
 */
const SCANNED_BY_MS = 120_000;

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

/**
 * The forms of a number that must never appear: as written, its digits without the plus sign, its
 * digits without the country code, and its last seven digits.
 */
function formsOf(number: string): string[] {
  const digits = number.slice(1);
  return [number, digits, digits.slice(1), digits.slice(-7)];
}

/**
 * The caller key the app's own pairing service gives a number, whole and as every part of it that
 * `keyFormsOf` looks for. A keyed hash of the number never holds the number.
 */
function callerKeyFormsOf(testApp: TestApp, number: string): string[] {
  const key: string = registerServicesOf(testApp.app.fastify).pairing.callerKey(number);
  for (const form of formsOf(number)) expect(key).not.toContain(form);
  return keyFormsOf(key);
}

/**
 * Fails when any record of the app's log, as JSON text, holds one of `values`. A value of digits
 * alone is searched outside the logger's own time, which can hold it by chance.
 */
function expectNoLogRecordHolds(testApp: TestApp, values: readonly string[]): void {
  const records = testApp.capture.records();
  expect(records.length).toBeGreaterThan(0);
  for (const record of records) {
    const text = JSON.stringify(record);
    const withoutTime = JSON.stringify(
      typeof record.time === 'number' ? { ...record, time: undefined } : record,
    );
    for (const value of values) {
      expect(/^\d+$/.test(value) ? withoutTime : text).not.toContain(value);
    }
  }
}

/**
 * Fails when the logger hid anything in these lines: a line withheld whole, or a line holding the
 * logger's mark for a removed value or a cut text.
 *
 * The value checks above read the log after the logger's redaction, which replaces every value
 * under a key named for a caller, a phone, a number or a sender, every group of four or more
 * digits and every token longer than 31 characters. A number or caller key handed to the logger
 * in any of these ways never shows as itself, so only this check can see it: it leaves a mark.
 */
function expectNothingHidden(lines: readonly string[]): void {
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).not.toBe(WITHHELD_LINE);
    expect(line).not.toContain(REDACTED);
    expect(line).not.toContain(TRUNCATED);
  }
}

/** Fails when any message the app sent on the relay socket holds one of `values`. */
function expectNoRelayMessageHolds(call: RelayCall, values: readonly string[]): void {
  const messages = call.messages();
  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    for (const value of values) expect(text).not.toContain(value);
  }
}

/** The handle that the app gave the call connected last. */
function lastHandle(testApp: TestApp): string {
  const connected = testApp.capture.records().filter(({ msg }) => msg === 'relay call connected');
  const handle = connected.at(-1)?.call;
  if (typeof handle !== 'string') throw new Error('The connected call has no handle.');
  return handle;
}

interface WholeCall {
  /** The answer to the incoming-call webhook. */
  readonly answer: DialAnswer;
  readonly call: RelayCall;
}

/**
 * One whole call through the real app, dialled with `from` in From (and in Caller, which the
 * platform fills the same way): the welcome, a key with no action there, caller speech, then the
 * call's path. A staffed call presses 2 and is asked for its code. A solo call presses 1 and, once the
 * items of its demo are scanned and read out, asks for the total, presses 9 with nothing waiting and 8
 * for the review total; it says nothing there, since speech in a demo goes to the language model. Each
 * input is answered with at least one line. Then comes the end of the call, by the number's status
 * callback (which carries From as well) or by the relay socket closing. Resolves once the relay and the
 * register's services have each torn the call down.
 */
async function wholeCall(
  testApp: TestApp,
  caller: MockRelayCaller,
  from: string,
  end: CallEnd,
  path: CallPath,
): Promise<WholeCall> {
  const relayEndsBefore = linesWith(testApp.capture, 'relay call ended');
  const teardownsBefore = linesWith(testApp.capture, 'call torn down');
  const answer = await caller.dial({ fields: { From: from, Caller: from } });
  expect(answer.status).toBe(200);
  expect(answer.twiml?.relayToken).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  const call = await caller.connect({ closeOnEnd: false });
  await flush(call, testApp.scheduler);
  expect(call.utterances()).toEqual([welcome()]);

  const pressing = (key: string) => (): void => {
    call.press(key);
  };
  const inputs: readonly (() => void)[] = [
    // A key with no action at the welcome.
    pressing('4'),
    () => {
      call.say(SPOKEN);
    },
    ...(path === 'staffed' ? ['2'] : ['1', '3', '9', '8']).map(pressing),
  ];
  for (const [index, input] of inputs.entries()) {
    const heard = call.utterances().length;
    input();
    await flush(call, testApp.scheduler);
    expect(call.utterances().length).toBeGreaterThan(heard);
    // The 1 that starts a demo: its items are then scanned one by one while the caller is quiet.
    if (path === 'solo' && index === 2) await flush(call, testApp.scheduler, SCANNED_BY_MS);
  }
  // The call was where its path leads, and not still at the welcome.
  const said = call.utterances().join('\n');
  if (path === 'staffed') {
    expect(call.utterances().at(-1)).toContain(CODE_PROMPT);
    expect(said).not.toContain(TOTAL_WORDS);
  } else {
    // The total of the sample, for 3 and again for 8. The one that the call read by itself is apart.
    const { said: answers, read } = apartFromTheReading(
      testApp.capture.records(),
      lastHandle(testApp),
      call.utterances(),
    );
    expect(answers.join('\n').split(TOTAL_WORDS)).toHaveLength(3);
    expect(read.at(-2)).toContain(TOTAL_WORDS);
    expect(read.at(-1), 'and once how to hear less').toBe(HOW_TO_CHANGE);
    expect(said).not.toContain(CODE_PROMPT);
  }

  if (end === 'status callback') {
    const ended = await caller.postStatus({
      CallStatus: 'completed',
      From: from,
      Caller: from,
      To: TEST_NUMBER,
      Called: TEST_NUMBER,
      Direction: 'inbound',
    });
    expect(ended.status).toBe(200);
  } else {
    call.hangUp();
  }
  await call.closed;
  await vi.waitFor(async () => {
    await testApp.scheduler.advanceByAsync(0);
    expect(linesWith(testApp.capture, 'relay call ended')).toBe(relayEndsBefore + 1);
    expect(linesWith(testApp.capture, 'call torn down')).toBe(teardownsBefore + 1);
  });
  return { answer, call };
}

describe('[T15] the caller’s number in whole calls through the real app', () => {
  const numbers: readonly (readonly [string, string])[] = [
    ['a number of the example range', CALLER_NUMBER],
    ['the reserved test number', TEST_NUMBER],
  ];
  const cases = CALL_PATHS.flatMap((path) =>
    numbers.flatMap(([name, number]) => CALL_ENDS.map((end) => [path, name, end, number] as const)),
  );

  it.each(cases)(
    '[T15] a %s call from %s ended by the %s: no log record holds the number, its digits or its caller key, and neither does any relay message the server sends or the TwiML answer',
    async (path, _name, end, number) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      expect(testApp.config.voiceFlow).toBe('full');
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      const { answer, call } = await wholeCall(testApp, caller, number, end, path);

      const forbidden = [...formsOf(number), ...callerKeyFormsOf(testApp, number)];
      expectNoLogRecordHolds(testApp, forbidden);
      expectNothingHidden(testApp.capture.lines);
      expectNoRelayMessageHolds(call, forbidden);
      for (const value of forbidden) expect(answer.body).not.toContain(value);
      expectCleanLog(testApp.capture, [
        ...forbidden,
        ...SPOKEN_WORDS,
        answer.twiml?.relayToken ?? 'missing token',
        DIGIT_CALL_SID,
        LOCAL_VALUES.accountSid,
        LOCAL_VALUES.signingSecret,
      ]);
    },
  );

  it.each(CALL_PATHS)(
    '[T15] in production mode, a %s call from a number of the example range ended by the status callback leaves no trace of the number or its caller key',
    async (path) => {
      const testApp = await voiceTestApp({ env: productionSource() });
      expect(testApp.config.mode).toBe('production');
      expect(testApp.config.voiceFlow).toBe('full');
      const caller = callerFor(testApp.origin, PRODUCTION, { callSid: DIGIT_CALL_SID });
      const { answer, call } = await wholeCall(
        testApp,
        caller,
        CALLER_NUMBER,
        'status callback',
        path,
      );

      const forbidden = [...formsOf(CALLER_NUMBER), ...callerKeyFormsOf(testApp, CALLER_NUMBER)];
      expectNoLogRecordHolds(testApp, forbidden);
      expectNothingHidden(testApp.capture.lines);
      expectNoRelayMessageHolds(call, forbidden);
      for (const value of forbidden) expect(answer.body).not.toContain(value);
      expectCleanLog(testApp.capture, [
        ...forbidden,
        ...SPOKEN_WORDS,
        answer.twiml?.relayToken ?? 'missing token',
        DIGIT_CALL_SID,
        PRODUCTION_VALUES.accountSid,
        PRODUCTION_VALUES.authToken,
        PRODUCTION_VALUES.apiKey,
        PRODUCTION_VALUES.sessionSecret,
      ]);
    },
  );

  it.each(CALL_PATHS)(
    '[T15] two %s calls from two numbers on one app: neither number, nor the caller key the app’s pairing service gives each, reaches the log or the relay socket; that service gives a number the same key each time and the two numbers different keys',
    async (path) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const first = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      const second = callerFor(testApp.origin, LOCAL_VALUES, { callSid: OTHER_DIGIT_CALL_SID });
      const one = await wholeCall(testApp, first, CALLER_NUMBER, 'status callback', path);
      const two = await wholeCall(testApp, second, OTHER_CALLER_NUMBER, 'socket closing', path);

      // The keys are read from the pairing service: a staffed call ends here at the prompt for its
      // code, with no digit of one typed, and a solo call has no code, so neither hands its key to
      // pairing.
      const { pairing } = registerServicesOf(testApp.app.fastify);
      expect(pairing.callerKey(CALLER_NUMBER)).toBe(pairing.callerKey(CALLER_NUMBER));
      expect(pairing.callerKey(CALLER_NUMBER)).not.toBe(pairing.callerKey(OTHER_CALLER_NUMBER));

      const forbidden = [
        ...formsOf(CALLER_NUMBER),
        ...formsOf(OTHER_CALLER_NUMBER),
        ...callerKeyFormsOf(testApp, CALLER_NUMBER),
        ...callerKeyFormsOf(testApp, OTHER_CALLER_NUMBER),
      ];
      expectNoLogRecordHolds(testApp, forbidden);
      expectNothingHidden(testApp.capture.lines);
      expectNoRelayMessageHolds(one.call, forbidden);
      expectNoRelayMessageHolds(two.call, forbidden);
      expectCleanLog(testApp.capture, [
        ...forbidden,
        ...SPOKEN_WORDS,
        DIGIT_CALL_SID,
        OTHER_DIGIT_CALL_SID,
        LOCAL_VALUES.accountSid,
        LOCAL_VALUES.signingSecret,
      ]);
    },
  );
});

describe('[T15] the log checks of these tests', () => {
  it('[T15] the last seven digits of a number that only the logger’s own time holds pass; the same digits anywhere else fail', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const tail = CALLER_NUMBER.slice(-7);
    const line = { level: 30, time: Number(`179847${tail}`), msg: 'a line' };
    // The search reads the log alone, so each case is the app with a log of one written line.
    const holding = (fields: Record<string, unknown>): TestApp => {
      const capture = createLineCapture();
      capture.destination.write(`${JSON.stringify({ ...line, ...fields })}\n`);
      return { ...testApp, capture };
    };
    expect(holding({}).capture.lines.join('')).toContain(tail);
    expect(() => expectNoLogRecordHolds(holding({}), formsOf(CALLER_NUMBER))).not.toThrow();
    for (const leak of [
      { count: Number(tail) },
      { durationMs: Number(tail) },
      { detail: { time: Number(tail) } },
      { note: `from ${tail}` },
      { msg: `heard ${tail}` },
    ]) {
      expect(() => expectNoLogRecordHolds(holding(leak), formsOf(CALLER_NUMBER))).toThrow(
        `not to contain '${tail}'`,
      );
    }
  });

  it.each([
    ['a prefix of the shortest length looked for', 0, KEY_PART_LENGTH],
    ['a prefix of 16 characters', 0, 16],
    ['a middle part of the shortest length looked for', 27, KEY_PART_LENGTH],
    ['a middle part of 13 characters', 22, 13],
    ['a suffix of the shortest length looked for', 64 - KEY_PART_LENGTH, KEY_PART_LENGTH],
  ] as const)(
    '[T15] passes a log without the caller key and fails on %s of it logged through the app’s logger',
    async (_name, start, length) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const forms = callerKeyFormsOf(testApp, CALLER_NUMBER);
      expectNoLogRecordHolds(testApp, forms);
      expectCleanLog(testApp.capture, forms);
      const key = registerServicesOf(testApp.app.fastify).pairing.callerKey(CALLER_NUMBER);
      const part = key.slice(start, start + length);
      expect(part).toHaveLength(length);
      testApp.app.fastify.log.info({ note: part }, 'part of a key was logged');
      // The logger leaves so short a part as it is, so only the value checks can find it.
      expect(testApp.capture.lines.at(-1)).toContain(`"${part}"`);
      expectNothingHidden(testApp.capture.lines);
      expect(() => {
        expectNoLogRecordHolds(testApp, forms);
      }).toThrow();
      expect(() => {
        expectCleanLog(testApp.capture, forms);
      }).toThrow();
    },
  );

  /** Ways a call's number or caller key could be handed to the call's logger by mistake. */
  const leaks: readonly (readonly [
    string,
    (logger: AppLogger, key: string, handle: string) => void,
  ])[] = [
    [
      'the number under a name of its own',
      (logger) => {
        logger.info({ callerNumber: CALLER_NUMBER }, 'a call was admitted');
      },
    ],
    [
      'the number under a neutral name',
      (logger) => {
        logger.info({ note: CALLER_NUMBER }, 'a call was admitted');
      },
    ],
    [
      'the number in the message',
      (logger) => {
        logger.info('a call came from %s', CALLER_NUMBER);
      },
    ],
    [
      'a record of the call that holds the number',
      (logger, _key, handle) => {
        logger.info({ accepted: { handle, callerNumber: CALLER_NUMBER } }, 'a call was accepted');
      },
    ],
    [
      'the caller key under a name of its own',
      (logger, key) => {
        logger.info({ callerKey: key }, 'a caller key was made');
      },
    ],
    [
      'the caller key under a neutral name',
      (logger, key) => {
        logger.info({ note: key }, 'a caller key was made');
      },
    ],
  ];

  const leakCases = CALL_PATHS.flatMap((path) =>
    leaks.map(([name, leak]) => [name, path, leak] as const),
  );

  it.each(leakCases)(
    '[T15] when %s is logged, after a whole %s call has ended, through a child of the app’s logger bound to the call’s handle as the voice plugin binds a call’s logger, the value checks cannot see it and the check that nothing was hidden fails',
    async (_name, path, leak) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      await wholeCall(testApp, caller, CALLER_NUMBER, 'socket closing', path);
      const forbidden = [...formsOf(CALLER_NUMBER), ...callerKeyFormsOf(testApp, CALLER_NUMBER)];
      expectNothingHidden(testApp.capture.lines);

      // The voice plugin gives each call the app's logger bound to the call's handle.
      const handle = connectedHandle(testApp.capture);
      const key = registerServicesOf(testApp.app.fastify).pairing.callerKey(CALLER_NUMBER);
      leak(testApp.app.context.logger.child({ call: handle }), key, handle);

      expectNoLogRecordHolds(testApp, forbidden);
      expectCleanLog(testApp.capture, forbidden);
      expect(() => {
        expectNothingHidden(testApp.capture.lines);
      }).toThrow();
    },
  );
});

describe('[T15] a call whose From holds no number', () => {
  const withheld: readonly (readonly [string, string])[] = [
    ['anonymous', 'anonymous'],
    ['an empty value', ''],
    ['a client identity', 'client:xylophonist'],
  ];
  const cases = CALL_PATHS.flatMap((path) =>
    withheld.flatMap(([name, from]) => CALL_ENDS.map((end) => [path, name, end, from] as const)),
  );

  it.each(cases)(
    '[T15] a %s call dialled with %s in From and ended by the %s is answered and says the same lines as such a call dialled with a number',
    async (path, _name, end, from) => {
      const numbered = await voiceTestApp({ env: localVoiceEnv('full') });
      const reference = await wholeCall(
        numbered,
        callerFor(numbered.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID }),
        CALLER_NUMBER,
        end,
        path,
      );

      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      const { answer, call } = await wholeCall(testApp, caller, from, end, path);

      expect(answer.status).toBe(reference.answer.status);
      expect(answer.contentType).toBe(reference.answer.contentType);
      expect(answer.twiml?.attributes).toEqual(reference.answer.twiml?.attributes);
      expect(call.utterances()).toEqual(reference.call.utterances());
      expect(call.closeInfo()).toEqual(reference.call.closeInfo());

      // The value in From, and a client identity's name alone, reach the log no more than a number.
      const forbidden = from === '' ? [] : [from, from.replace(/^client:/, '')];
      expectNoLogRecordHolds(testApp, forbidden);
      expectNothingHidden(testApp.capture.lines);
      expectNothingHidden(numbered.capture.lines);
      expectNoRelayMessageHolds(call, forbidden);
      expectCleanLog(testApp.capture, [
        ...forbidden,
        ...SPOKEN_WORDS,
        answer.twiml?.relayToken ?? 'missing token',
        DIGIT_CALL_SID,
        LOCAL_VALUES.accountSid,
        LOCAL_VALUES.signingSecret,
      ]);
    },
  );
});
