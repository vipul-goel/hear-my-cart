import {
  REDACTED,
  TRUNCATED,
  WITHHELD_LINE,
  createLineCapture,
  type AppLogger,
} from '@hear-my-cart/server/logging';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRODUCTION_VALUES, productionSource } from '../../support/environments.js';
import { closeAllTestApps, type TestApp } from '../../support/harness.js';
import {
  TEST_NUMBER,
  signWebhook,
  type HttpAnswer,
  type MockRelayCaller,
  type RelayCall,
  type WebhookOptions,
} from '../../support/mock-relay-caller/index.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  STATUS_URL,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  expectCleanLog,
  flush,
  linesWith,
  localVoiceEnv,
  voiceTestApp,
} from './voice-call.js';

/*
 * The answer to the platform's callback after a relay session, through the real app
 * (docs/TEST_PLAN.md T14: the caller is told to pair again if still reachable; docs/EDGE_CASES.md
 * EC-CALL-11 and EC-CALL-18). When the callback reports that the session failed while the call is
 * still in progress, the answer is one line said in the platform's own voice, then a hang-up. The
 * answer rests on the callback's own fields, so a server that restarted and does not know the call
 * gives the same answer. Every other callback gets the plain hang-up, and the call is torn down as
 * for any other end.
 */

/** The line, written out in full. */
const LOST_CONNECTION_WORDS =
  'This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.';

/** The two statuses of the one callback that gets the line. */
const SESSION_FAILED_DURING_CALL = { SessionStatus: 'failed', CallStatus: 'in-progress' } as const;

/** A caller number from the range kept for examples, so it reaches no one. */
const CALLER_NUMBER = '+14155550123';
/** Values the platform's callbacks carry, recognisable in a log. */
const SESSION_ID = 'VX' + '0123456789abcdef'.repeat(2);
const SESSION_DURATION = '4815';
const CALLER_NAME = 'Xylophone Marmalade';

const PRODUCTION = {
  accountSid: PRODUCTION_VALUES.accountSid,
  signingSecret: PRODUCTION_VALUES.authToken,
} as const;
const OTHER_SECRET = 'v'.repeat(40);
const OTHER_ACCOUNT = 'AC' + 'e'.repeat(32);

/** The log lines a call's teardown leaves: the relay's, the call session's and the services'. */
const TEARDOWN_LINES: readonly string[] = [
  'relay call ended',
  'the call session ended',
  'call torn down',
];

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

/**
 * The fields of a status callback: the given statuses, the fields the platform sends with every
 * call webhook, and the relay session's own fields when the callback reports a session status.
 */
function callbackFields(statuses: Readonly<Record<string, string>>): Record<string, string> {
  const session: Readonly<Record<string, string>> = Object.hasOwn(statuses, 'SessionStatus')
    ? { SessionId: SESSION_ID, SessionDuration: SESSION_DURATION }
    : {};
  return {
    From: CALLER_NUMBER,
    Caller: CALLER_NUMBER,
    To: TEST_NUMBER,
    Called: TEST_NUMBER,
    Direction: 'inbound',
    CallerName: CALLER_NAME,
    ...session,
    ...statuses,
  };
}

/** The forms of a number: as written, without the plus sign, without the country code, its tail. */
function formsOf(number: string): string[] {
  const digits = number.slice(1);
  return [number, digits, digits.slice(1), digits.slice(-7)];
}

/** Every value of the requests these tests send that must stay out of the log. */
const REQUEST_VALUES: readonly string[] = [
  DIGIT_CALL_SID,
  LOCAL_VALUES.accountSid,
  LOCAL_VALUES.signingSecret,
  ...formsOf(CALLER_NUMBER),
  ...formsOf(TEST_NUMBER),
  SESSION_ID,
  SESSION_DURATION,
  CALLER_NAME,
];

/**
 * Fails when the logger hid anything in these lines: a line withheld whole, or a line holding the
 * logger's mark for a removed value or a cut text.
 *
 * The value checks read the log after the logger's redaction, which replaces every value under a
 * key named for a call SID, a caller, a number or a sender, every group of four or more digits and
 * every token longer than 31 characters, such as a call SID. A value of a request handed to the
 * logger in any of these ways never shows as itself, so only this check can see it: it leaves a
 * mark.
 */
function expectNothingHidden(lines: readonly string[]): void {
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).not.toBe(WITHHELD_LINE);
    expect(line).not.toContain(REDACTED);
    expect(line).not.toContain(TRUNCATED);
  }
}

/**
 * The shared log check on these lines alone. It searches a value of digits alone outside the
 * logger's own time, which can hold it by chance, and every other value in the raw lines.
 */
function expectNoValueIn(lines: readonly string[], values: readonly string[]): void {
  const capture = createLineCapture();
  for (const line of lines) capture.destination.write(line);
  expectCleanLog(capture, values);
}

/* ------------------------------------------------------------------------------------------ *
 * Reading a TwiML answer
 * ------------------------------------------------------------------------------------------ */

const XML_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
};

function unescapeXml(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|apos);|&#([0-9]+);/g, (entity, code?: string) =>
    code === undefined ? (XML_ENTITIES[entity] ?? entity) : String.fromCodePoint(Number(code)),
  );
}

/** What a TwiML document holds inside its `<Response>`, or null when it is not one. */
function responseContent(document: string): string | null {
  const match = /^\s*(?:<\?xml\s[^>]*\?>)?\s*<Response>(.*)<\/Response>\s*$/s.exec(document);
  return match?.[1] ?? null;
}

const HANGUP = String.raw`(?:<Hangup\s*/>|<Hangup></Hangup>)`;
/** One `<Say>` with no attribute and text only, then `<Hangup>`, and nothing else. */
const SAY_THEN_HANGUP = new RegExp(String.raw`^\s*<Say>([^<]*)</Say>\s*${HANGUP}\s*$`);
/** `<Hangup>` alone. */
const HANGUP_ONLY = new RegExp(String.raw`^\s*${HANGUP}\s*$`);

/** How many times `part` occurs in `text`. */
function occurrences(text: string, part: string): number {
  return text.split(part).length - 1;
}

/**
 * The answer that says the line: 200, the media type of the app's other TwiML answers, and a
 * document that says the words once, in a `<Say>` with no attribute, then hangs up.
 */
function expectLineThenHangUp(answer: HttpAnswer, twimlType: string | undefined): void {
  expect(answer.status).toBe(200);
  expect(answer.contentType).toBe(twimlType);
  const content = responseContent(answer.body);
  expect(content, answer.body).not.toBeNull();
  const said = SAY_THEN_HANGUP.exec(content ?? '');
  expect(said, answer.body).not.toBeNull();
  expect(unescapeXml(said?.[1] ?? '')).toBe(LOST_CONNECTION_WORDS);
  expect(occurrences(unescapeXml(answer.body), LOST_CONNECTION_WORDS)).toBe(1);
}

/** The plain hang-up: 200, the media type of the app's other TwiML answers, `<Hangup>` alone. */
function expectPlainHangUp(answer: HttpAnswer, twimlType: string | undefined): void {
  expect(answer.status).toBe(200);
  expect(answer.contentType).toBe(twimlType);
  const content = responseContent(answer.body);
  expect(content, answer.body).not.toBeNull();
  expect(content ?? '').toMatch(HANGUP_ONLY);
  expect(answer.body).not.toContain('lost its connection');
}

/* ------------------------------------------------------------------------------------------ *
 * Calls and their teardown
 * ------------------------------------------------------------------------------------------ */

interface Connected {
  readonly call: RelayCall;
  /** The media type of the TwiML that connected the call. */
  readonly twimlType: string | undefined;
}

/** Dials from the example number, connects the relay socket and hears the first line. */
async function connectedCall(testApp: TestApp, caller: MockRelayCaller): Promise<Connected> {
  const answer = await caller.dial({ fields: { From: CALLER_NUMBER, Caller: CALLER_NUMBER } });
  expect(answer.status).toBe(200);
  expect(answer.twiml?.relayToken).toMatch(/^[A-Za-z0-9_-]{20,}$/);
  expect(answer.contentType).toMatch(/xml/);
  const call = await caller.connect({ closeOnEnd: false });
  await flush(call, testApp.scheduler);
  expect(call.utterances().length).toBeGreaterThan(0);
  return { call, twimlType: answer.contentType };
}

/** Lets the app's due timers run, then counts each teardown line. */
async function teardownCounts(testApp: TestApp): Promise<number[]> {
  await testApp.scheduler.advanceByAsync(0);
  return TEARDOWN_LINES.map((message) => linesWith(testApp.capture, message));
}

/** Waits until each teardown line has been written once; a second line of any of them fails. */
async function expectTornDownOnce(testApp: TestApp): Promise<void> {
  await vi.waitFor(async () => {
    expect(await teardownCounts(testApp)).toEqual([1, 1, 1]);
  });
}

/** The teardown lines, without the logger's own fields and the call's handle. */
function teardownTrace(testApp: TestApp): Record<string, unknown>[] {
  return testApp.capture
    .records()
    .filter((record) => typeof record.msg === 'string' && TEARDOWN_LINES.includes(record.msg))
    .map((record) => {
      const copy: Record<string, unknown> = { ...record };
      delete copy.level;
      delete copy.time;
      delete copy.call;
      return copy;
    });
}

/** The call goes on: its socket is open, nothing was torn down, and a key still gets a line. */
async function expectCallGoesOn(testApp: TestApp, call: RelayCall): Promise<void> {
  await flush(call, testApp.scheduler);
  expect(call.closeInfo()).toBeNull();
  expect(await teardownCounts(testApp)).toEqual([0, 0, 0]);
  const heard = call.utterances().length;
  call.press('4');
  await flush(call, testApp.scheduler);
  expect(call.utterances().length).toBeGreaterThan(heard);
}

/* ------------------------------------------------------------------------------------------ *
 * The line before the hang-up
 * ------------------------------------------------------------------------------------------ */

describe('[T14] the callback reporting that the relay session failed while the call is in progress', () => {
  it('[T14] on a connected call: 200, the TwiML media type, the line once in a Say with no attribute, then Hangup, and the call is torn down once, as for any other end', async () => {
    // A call ended by the callback of a session that ended normally, to compare the teardown with.
    const plainApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const plainCaller = callerFor(plainApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const plain = await connectedCall(plainApp, plainCaller);
    expectPlainHangUp(
      await plainCaller.postStatus(
        callbackFields({ SessionStatus: 'ended', CallStatus: 'in-progress' }),
      ),
      plain.twimlType,
    );
    await plain.call.closed;
    await expectTornDownOnce(plainApp);
    expectCleanLog(plainApp.capture, REQUEST_VALUES);
    expectNothingHidden(plainApp.capture.lines);

    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const { call, twimlType } = await connectedCall(testApp, caller);

    expectLineThenHangUp(
      await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL)),
      twimlType,
    );
    // The server ends the call: it closes the relay socket normally.
    expect(await call.closed).toMatchObject({ code: 1000 });
    await expectTornDownOnce(testApp);
    expect(teardownTrace(testApp)).toEqual(teardownTrace(plainApp));

    // The same callback again, as a retry: the same answer, from its own fields, and no teardown.
    expectLineThenHangUp(
      await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL)),
      twimlType,
    );
    expect(await teardownCounts(testApp)).toEqual([1, 1, 1]);

    // The number's status callback that follows changes nothing and gets the plain hang-up.
    expectPlainHangUp(
      await caller.postStatus(callbackFields({ CallStatus: 'completed' })),
      twimlType,
    );
    expect(await teardownCounts(testApp)).toEqual([1, 1, 1]);

    // The platform says the line from the answer; it never goes over the relay socket.
    for (const message of call.messages()) {
      expect(JSON.stringify(message)).not.toContain('lost its connection');
    }
    expectCleanLog(testApp.capture, REQUEST_VALUES);
    expectNothingHidden(testApp.capture.lines);
  });

  it('[T14] when the relay socket drops first and the callback follows, the order the platform uses: the same answer, and the call is torn down once', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const { call, twimlType } = await connectedCall(testApp, caller);

    // The socket drops with no closing handshake.
    caller.close();
    await call.closed;
    await expectTornDownOnce(testApp);

    expectLineThenHangUp(
      await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL)),
      twimlType,
    );
    expectPlainHangUp(
      await caller.postStatus(callbackFields({ CallStatus: 'completed' })),
      twimlType,
    );
    expect(await teardownCounts(testApp)).toEqual([1, 1, 1]);
    expectCleanLog(testApp.capture, REQUEST_VALUES);
    expectNothingHidden(testApp.capture.lines);
  });

  it('[T14] for a call whose relay socket never connected: the line, and a socket that comes after it is refused without a line', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const dialled = await caller.dial({ fields: { From: CALLER_NUMBER, Caller: CALLER_NUMBER } });
    expect(dialled.status).toBe(200);

    expectLineThenHangUp(
      await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL)),
      dialled.contentType,
    );
    // The call is over: its relay token no longer connects it.
    const late = await caller.connect({ closeOnEnd: false });
    await late.closed;
    expect(late.utterances()).toEqual([]);
    expect(linesWith(testApp.capture, 'relay call connected')).toBe(0);
    expectCleanLog(testApp.capture, REQUEST_VALUES);
    expectNothingHidden(testApp.capture.lines);
  });

  it.each([
    ['after the app that connected the call has stopped, as in a restart', true],
    ['for a call no app ever admitted', false],
  ] as const)(
    '[T14] on a fresh app, %s: the same answer, and nothing is torn down',
    async (_name, restart) => {
      // The answer a connected call gets, to compare with.
      const referenceApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const referenceCaller = callerFor(referenceApp.origin, LOCAL_VALUES, {
        callSid: DIGIT_CALL_SID,
      });
      const reference = await connectedCall(referenceApp, referenceCaller);
      const expected = await referenceCaller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL));
      expectLineThenHangUp(expected, reference.twimlType);
      expectCleanLog(referenceApp.capture, REQUEST_VALUES);
      expectNothingHidden(referenceApp.capture.lines);

      if (restart) {
        const stopped = await voiceTestApp({ env: localVoiceEnv('full') });
        const first = callerFor(stopped.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
        const { call } = await connectedCall(stopped, first);
        await stopped.close();
        await call.closed;
        expectCleanLog(stopped.capture, REQUEST_VALUES);
        expectNothingHidden(stopped.capture.lines);
      }

      const fresh = await voiceTestApp({ env: localVoiceEnv('full') });
      const caller = callerFor(fresh.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      const answer = await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL));
      expectLineThenHangUp(answer, reference.twimlType);
      expect(answer).toEqual(expected);
      expect(await teardownCounts(fresh)).toEqual([0, 0, 0]);
      expectCleanLog(fresh.capture, REQUEST_VALUES);
      expectNothingHidden(fresh.capture.lines);
    },
  );

  it('[T14] in production mode: the same answer, and the call is torn down once', async () => {
    const testApp = await voiceTestApp({ env: productionSource() });
    expect(testApp.config.mode).toBe('production');
    const caller = callerFor(testApp.origin, PRODUCTION, { callSid: DIGIT_CALL_SID });
    const { call, twimlType } = await connectedCall(testApp, caller);

    expectLineThenHangUp(
      await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL)),
      twimlType,
    );
    expect(await call.closed).toMatchObject({ code: 1000 });
    await expectTornDownOnce(testApp);
    expectCleanLog(testApp.capture, [
      DIGIT_CALL_SID,
      ...formsOf(CALLER_NUMBER),
      SESSION_ID,
      CALLER_NAME,
      PRODUCTION_VALUES.accountSid,
      PRODUCTION_VALUES.authToken,
      PRODUCTION_VALUES.apiKey,
      PRODUCTION_VALUES.sessionSecret,
    ]);
    expectNothingHidden(testApp.capture.lines);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The plain hang-up
 * ------------------------------------------------------------------------------------------ */

describe('[T14] every other status callback gets the plain hang-up', () => {
  const statusCase = (
    name: string,
    statuses: Readonly<Record<string, string>>,
  ): readonly [string, Readonly<Record<string, string>>] => [name, statuses];
  /** Every call status of the platform but in-progress. */
  const otherCallStatuses = [
    'completed',
    'ringing',
    'queued',
    'busy',
    'failed',
    'no-answer',
    'canceled',
  ];
  const plainCases = [
    statusCase('SessionStatus ended', { SessionStatus: 'ended' }),
    statusCase('SessionStatus ended while the call is in progress', {
      SessionStatus: 'ended',
      CallStatus: 'in-progress',
    }),
    statusCase('SessionStatus ended once the call completed', {
      SessionStatus: 'ended',
      CallStatus: 'completed',
    }),
    statusCase('SessionStatus completed', { SessionStatus: 'completed' }),
    statusCase('SessionStatus completed while the call is in progress', {
      SessionStatus: 'completed',
      CallStatus: 'in-progress',
    }),
    statusCase('SessionStatus completed once the call completed', {
      SessionStatus: 'completed',
      CallStatus: 'completed',
    }),
    statusCase('SessionStatus failed with no CallStatus', { SessionStatus: 'failed' }),
    statusCase('SessionStatus failed with an empty CallStatus', {
      SessionStatus: 'failed',
      CallStatus: '',
    }),
    ...otherCallStatuses.map((status) =>
      statusCase(`SessionStatus failed with CallStatus ${status}`, {
        SessionStatus: 'failed',
        CallStatus: status,
      }),
    ),
    statusCase('CallStatus completed with no SessionStatus', { CallStatus: 'completed' }),
  ];

  it.each(plainCases)(
    '[T14] %s, on a connected call: the plain hang-up, and the call is torn down once',
    async (_name, statuses) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      const { call, twimlType } = await connectedCall(testApp, caller);
      expectPlainHangUp(await caller.postStatus(callbackFields(statuses)), twimlType);
      expect(await call.closed).toMatchObject({ code: 1000 });
      await expectTornDownOnce(testApp);
      expectCleanLog(testApp.capture, REQUEST_VALUES);
      expectNothingHidden(testApp.capture.lines);
    },
  );

  it.each(plainCases)(
    '[T14] %s, for a call the app does not know: the plain hang-up',
    async (_name, statuses) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      // The media type of the app's TwiML, from the answer to another caller's incoming call.
      const other = await callerFor(testApp.origin, LOCAL_VALUES).dial();
      expect(other.status).toBe(200);
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      expectPlainHangUp(await caller.postStatus(callbackFields(statuses)), other.contentType);
      expect(await teardownCounts(testApp)).toEqual([0, 0, 0]);
      expectCleanLog(testApp.capture, REQUEST_VALUES);
      expectNothingHidden(testApp.capture.lines);
    },
  );

  it('[T14] CallStatus in-progress with no SessionStatus, which ends nothing: the plain hang-up, and the call goes on', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    const { call, twimlType } = await connectedCall(testApp, caller);
    expectPlainHangUp(
      await caller.postStatus(callbackFields({ CallStatus: 'in-progress' })),
      twimlType,
    );
    await expectCallGoesOn(testApp, call);
    expectCleanLog(testApp.capture, REQUEST_VALUES);
    expectNothingHidden(testApp.capture.lines);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Refused callbacks
 * ------------------------------------------------------------------------------------------ */

describe('[T14] a status callback that is not correctly signed is refused and changes nothing', () => {
  const refused: readonly (readonly [
    string,
    (origin: string) => Omit<WebhookOptions, 'fields'>,
    Readonly<Record<string, string>>,
  ])[] = [
    ['no signature', () => ({ signature: { kind: 'omit' } }), SESSION_FAILED_DURING_CALL],
    [
      'a wrong signature',
      () => ({ signature: { kind: 'value', value: 'x'.repeat(28) } }),
      SESSION_FAILED_DURING_CALL,
    ],
    [
      'a signature made with another secret',
      () => ({ signature: { kind: 'secret', secret: OTHER_SECRET } }),
      SESSION_FAILED_DURING_CALL,
    ],
    [
      'a signature over the address the test connects to',
      (origin) => ({ signature: { kind: 'url', url: `${origin}/voice/status` } }),
      SESSION_FAILED_DURING_CALL,
    ],
    [
      'the call status changed to in progress after signing',
      () => ({ changeAfterSigning: { CallStatus: 'in-progress' } }),
      { SessionStatus: 'failed', CallStatus: 'completed' },
    ],
    [
      'a correct signature naming another account',
      () => ({ accountSid: OTHER_ACCOUNT }),
      SESSION_FAILED_DURING_CALL,
    ],
  ];

  it.each(refused)(
    '[T14] with %s: 403 and no TwiML, the call goes on, and a correctly signed callback after it still gets the line',
    async (_name, options, statuses) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      const { call, twimlType } = await connectedCall(testApp, caller);

      const answer = await caller.postStatus(callbackFields(statuses), options(testApp.origin));
      expect(answer.status).toBe(403);
      expect(answer.contentType ?? '').not.toMatch(/xml/);
      expect(answer.body).not.toContain('<Response');
      expect(answer.body).not.toContain('lost its connection');
      await expectCallGoesOn(testApp, call);

      expectLineThenHangUp(
        await caller.postStatus(callbackFields(SESSION_FAILED_DURING_CALL)),
        twimlType,
      );
      expect(await call.closed).toMatchObject({ code: 1000 });
      await expectTornDownOnce(testApp);
      expectCleanLog(testApp.capture, [...REQUEST_VALUES, OTHER_ACCOUNT, OTHER_SECRET]);
      expectNothingHidden(testApp.capture.lines);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The log of these requests
 * ------------------------------------------------------------------------------------------ */

describe('[T15] the log of the status callbacks', () => {
  it('[T15] the lines written while the callbacks are answered or refused carry fixed words only: no number, no call SID, no other value of the requests', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
    await connectedCall(testApp, caller);
    const fresh = await voiceTestApp({ env: localVoiceEnv('full') });
    const freshCaller = callerFor(fresh.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });

    const requests: readonly (readonly [
      MockRelayCaller,
      Record<string, string>,
      Omit<WebhookOptions, 'fields'>,
      string | null,
    ])[] = [
      [caller, callbackFields(SESSION_FAILED_DURING_CALL), { signature: { kind: 'omit' } }, null],
      [
        caller,
        callbackFields(SESSION_FAILED_DURING_CALL),
        { signature: { kind: 'secret', secret: OTHER_SECRET } },
        OTHER_SECRET,
      ],
      [caller, callbackFields(SESSION_FAILED_DURING_CALL), {}, LOCAL_VALUES.signingSecret],
      [caller, callbackFields({ CallStatus: 'completed' }), {}, LOCAL_VALUES.signingSecret],
      [freshCaller, callbackFields(SESSION_FAILED_DURING_CALL), {}, LOCAL_VALUES.signingSecret],
      [freshCaller, callbackFields({ SessionStatus: 'ended' }), {}, LOCAL_VALUES.signingSecret],
    ];

    const linesBefore = testApp.capture.lines.length;
    const freshLinesBefore = fresh.capture.lines.length;
    const signatures: string[] = [];
    for (const [who, fields, options, secret] of requests) {
      await who.postStatus(fields, options);
      if (secret !== null) {
        signatures.push(
          signWebhook(secret, STATUS_URL, {
            CallSid: DIGIT_CALL_SID,
            AccountSid: LOCAL_VALUES.accountSid,
            ...fields,
          }),
        );
      }
    }
    await testApp.scheduler.advanceByAsync(0);
    await fresh.scheduler.advanceByAsync(0);

    const written = [
      ...testApp.capture.lines.slice(linesBefore),
      ...fresh.capture.lines.slice(freshLinesBefore),
    ];
    expect(written.length).toBeGreaterThan(0);
    const forbidden = [...REQUEST_VALUES, ...signatures, OTHER_SECRET];
    expectNoValueIn(written, forbidden);
    // The logger hid nothing in these lines, so no value of the requests was handed to it.
    expectNothingHidden(written);
    expectCleanLog(testApp.capture, forbidden);
    expectCleanLog(fresh.capture, forbidden);
  });

  it('[T15] a session duration that only the logger’s own time holds passes the check of these lines; the same digits anywhere else fail it', () => {
    const line = { level: 30, time: Number(`179847731${SESSION_DURATION}`), msg: 'a line' };
    const quiet = `${JSON.stringify(line)}\n`;
    expect(quiet).toContain(SESSION_DURATION);
    expect(() => expectNoValueIn([quiet], REQUEST_VALUES)).not.toThrow();
    for (const leak of [
      { count: Number(SESSION_DURATION) },
      { durationMs: Number(SESSION_DURATION) },
      { detail: { time: Number(SESSION_DURATION) } },
      { note: `lasted ${SESSION_DURATION}` },
      { msg: `heard ${SESSION_DURATION}` },
    ]) {
      const leaked = `${JSON.stringify({ ...line, ...leak })}\n`;
      expect(() => expectNoValueIn([quiet, leaked], REQUEST_VALUES)).toThrow(
        `not to contain '${SESSION_DURATION}'`,
      );
    }
  });

  /** Ways a value of a status callback could be handed to the logger by mistake. */
  const leaks: readonly (readonly [
    string,
    (logger: AppLogger, fields: Readonly<Record<string, string>>) => void,
  ])[] = [
    [
      'the call SID under a name of its own',
      (logger) => {
        logger.info({ callSid: DIGIT_CALL_SID }, 'call status received');
      },
    ],
    [
      'the call SID under a neutral name',
      (logger) => {
        logger.info({ note: DIGIT_CALL_SID }, 'call status received');
      },
    ],
    [
      'the call SID in the message',
      (logger) => {
        logger.info('call status received for %s', DIGIT_CALL_SID);
      },
    ],
    [
      'the caller number under a neutral name',
      (logger) => {
        logger.info({ note: CALLER_NUMBER }, 'call status received');
      },
    ],
    [
      'a record of the callback’s fields',
      (logger, fields) => {
        logger.info({ fields }, 'call status received');
      },
    ],
  ];

  it.each(leaks)(
    '[T15] when %s is logged to the app’s logger after the callback reporting a failed session was answered, the value checks cannot see it and the check that nothing was hidden fails on the lines written since that callback',
    async (_name, leak) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
      const caller = callerFor(testApp.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
      await connectedCall(testApp, caller);
      const linesBefore = testApp.capture.lines.length;
      const fields = callbackFields(SESSION_FAILED_DURING_CALL);
      expect((await caller.postStatus(fields)).status).toBe(200);
      await testApp.scheduler.advanceByAsync(0);
      expectNothingHidden(testApp.capture.lines.slice(linesBefore));

      leak(testApp.app.context.logger, fields);
      const written = testApp.capture.lines.slice(linesBefore);
      expectNoValueIn(written, REQUEST_VALUES);
      expectCleanLog(testApp.capture, REQUEST_VALUES);
      expect(() => {
        expectNothingHidden(written);
      }).toThrow();
    },
  );
});
