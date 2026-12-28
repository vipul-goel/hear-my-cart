import { probeGreeting } from '@hear-my-cart/server/voice/templates';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeAllTestApps } from '../../support/harness.js';
import {
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  connectedHandle,
  expectCleanLog,
  expectInfoNamesOnlyUnderName,
  flush,
  linesOf,
  linesWith,
  localVoiceEnv,
  traceLines,
  voiceTestApp,
} from './voice-call.js';

/*
 * The name of an `info` event in the log, through the real app, its signed webhook and its signed
 * relay socket, driven by the mock relay caller. The trace line of an `info` message, and the
 * refusal line of an `info` message sent first, carry the name the event gives itself when it is
 * 1 to 32 ASCII letters, and no name otherwise. The logger writes a token longer than 31
 * characters as its redaction marker. No other value of any message reaches the log.
 */

const ONE_LETTER = 'A';
const THIRTY_ONE = 'Thirtyone' + 'x'.repeat(22);
const THIRTY_TWO = 'Thirtytwo' + 'y'.repeat(23);
const THIRTY_THREE = 'Thirtythree' + 'z'.repeat(22);
const WITH_DIGIT = 'agent5peaking';
const WITH_SPACE = 'agent speaking';

/** The value each info message here carries. None of it may reach the log. */
const VALUE = { utteranceId: '4815162342', note: 'Markervalue words' };
/** The extra top-level field each info message here carries. Its value may not reach the log. */
const EXTRA = 'Markerextra';

/** The field names of each info message here, as its line gives them. */
const INFO_FIELDS = {
  fieldNames: ['extra', 'name', 'type', 'value'],
  valueFieldNames: ['note', 'utteranceId'],
};

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  // The strict keypad check of every app this test created, after the apps have closed.
  checkWatchedLogs();
});

describe('[T15] the name of an info event in the log of the real app', () => {
  it('[T15] a trace line carries a name of 1 or 31 letters as sent, one of 32 only as the redaction marker, and no other name', async () => {
    expect([ONE_LETTER, THIRTY_ONE, THIRTY_TWO, THIRTY_THREE].map((name) => name.length)).toEqual([
      1, 31, 32, 33,
    ]);
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    const answer = await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);

    const sent: unknown[] = [
      ONE_LETTER,
      THIRTY_ONE,
      THIRTY_TWO,
      THIRTY_THREE,
      WITH_DIGIT,
      WITH_SPACE,
      5,
    ];
    for (const name of sent) call.sendInfo({ name, value: VALUE, extra: EXTRA });
    // A name inside the value is not the event's name, and a message of another type has none.
    call.sendInfo({ value: { name: 'nestedName' } });
    call.sendFrame({ type: 'speakerChanged', name: 'observedName', speaker: 'Markerspeaker' });
    await flush(call, testApp.scheduler);
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp.capture, 'relay call ended')).toBe(1);
    });

    const handle = connectedHandle(testApp.capture);
    const traced = { call: handle, event: 'relayMessage' };
    const info = (name?: string): Record<string, unknown> => ({
      ...traced,
      relayType: 'info',
      ...(name === undefined ? {} : { name }),
      ...INFO_FIELDS,
    });
    const lines = traceLines(testApp.capture);
    expect(lines).toStrictEqual([
      info(ONE_LETTER),
      info(THIRTY_ONE),
      info('[redacted]'),
      info(),
      info(),
      info(),
      info(),
      { ...traced, relayType: 'info', fieldNames: ['type', 'value'], valueFieldNames: ['name'] },
      {
        ...traced,
        relayType: 'observed',
        reportedType: 'speakerChanged',
        fieldNames: ['name', 'speaker', 'type'],
      },
    ]);
    for (const line of lines.slice(3)) expect(line).not.toHaveProperty('name');

    // The 31-letter name is written once, as the name of its own line.
    expect(testApp.capture.lines.join('').split(THIRTY_ONE)).toHaveLength(2);
    expectInfoNamesOnlyUnderName(testApp.capture, [THIRTY_ONE]);
    expectCleanLog(testApp.capture, [
      THIRTY_TWO,
      'y'.repeat(23),
      THIRTY_THREE,
      WITH_DIGIT,
      WITH_SPACE,
      'nestedName',
      'observedName',
      'Markerspeaker',
      'Markervalue',
      EXTRA,
      answer.twiml?.relayToken ?? 'missing token',
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);
  });

  it('[T15] an info event sent as the first message is refused, and its refusal line carries its name by the same rule', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv() });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    const answer = await caller.dial();
    const sent: unknown[] = [
      ONE_LETTER,
      'agentSpeaking',
      THIRTY_ONE,
      THIRTY_TWO,
      THIRTY_THREE,
      WITH_DIGIT,
      WITH_SPACE,
      5,
    ];
    for (const name of sent) {
      const refused = await caller.connect({ sendSetup: false });
      refused.sendInfo({ name, value: VALUE, extra: EXTRA });
      expect(await refused.closed).toEqual({ code: 1008, reason: 'policy violation' });
    }

    const refusal = (name?: string): Record<string, unknown> => ({
      outcome: 'refused',
      reason: 'not-setup',
      frameKind: 'text',
      relayType: 'info',
      ...(name === undefined ? {} : { name }),
      ...INFO_FIELDS,
    });
    const lines = linesOf(testApp.capture, 'relay socket refused');
    expect(lines).toStrictEqual([
      refusal(ONE_LETTER),
      // The line of a speaking event also says that its value is neither `on` nor `off`.
      { ...refusal('agentSpeaking'), speaking: 'other' },
      refusal(THIRTY_ONE),
      refusal('[redacted]'),
      refusal(),
      refusal(),
      refusal(),
      refusal(),
    ]);
    for (const line of lines.slice(4)) expect(line).not.toHaveProperty('name');
    expect(linesWith(testApp.capture, 'relay call connected')).toBe(0);
    expect(linesWith(testApp.capture, 'relay message received')).toBe(0);
    expectInfoNamesOnlyUnderName(testApp.capture, ['agentSpeaking', THIRTY_ONE]);
    expectCleanLog(testApp.capture, [
      THIRTY_TWO,
      'y'.repeat(23),
      THIRTY_THREE,
      WITH_DIGIT,
      WITH_SPACE,
      'Markervalue',
      EXTRA,
      answer.twiml?.relayToken ?? 'missing token',
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);

    // The refusals changed nothing: the call still connects with a first message that is a setup.
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    expect(call.utterances()).toEqual([probeGreeting()]);
  });
});
