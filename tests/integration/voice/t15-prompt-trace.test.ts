import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../support/harness.js';
import { turnPrompt } from '../../support/mock-relay-caller/index.js';
import {
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  connectedHandle,
  expectCleanLog,
  flush,
  linesOf,
  linesWith,
  localVoiceEnv,
  traceLines,
  voiceTestApp,
} from './voice-call.js';
import {
  GUARD_MS,
  answersOf,
  expectNothingDone,
  playOut,
  questionAsked,
} from './waiting-question-support.js';

/*
 * What the log says of the caller's words, over the real app, its signed webhook and its signed relay
 * socket (docs/FEATURES.md, F08; docs/TEST_PLAN.md, T15). To measure how late the platform reports the
 * start of speech, the line of a prompt says whether the prompt is final and where in the caller's
 * turn it stands, in fixed words. It says nothing of the words themselves: not what they are, how
 * many, how long or in which language. A state that the platform is not known to give is logged as
 * none, and changes nothing about the call.
 */

const NUMBER_OF_WORDS = ['marmalade', 'gherkins'] as const;
const WORDS = NUMBER_OF_WORDS.join(' with ');

/** The states the platform is known to give, and what else a message can carry in their place. */
const KNOWN = ['start', 'interim', 'end'] as const;
const UNKNOWN: readonly unknown[] = [
  'started',
  'START',
  'end ',
  '',
  'x'.repeat(5_000),
  7,
  true,
  null,
  ['start'],
  { state: 'start' },
];

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
});

/** The line of a prompt that the call got, with every field it may have. */
const promptLine = (
  call: string,
  part: 'final' | 'unfinished',
  turnState: string,
  given: boolean,
): Record<string, unknown> => ({
  call,
  event: 'relayMessage',
  relayType: 'prompt',
  part,
  turnState,
  fieldNames: ['lang', 'last', ...(given ? ['turnState'] : []), 'type', 'voicePrompt'],
});

describe('[T15] the line of a prompt in the log of the real app', () => {
  it('[F08][T15] says final or unfinished, and one of the three states or none, and nothing else of it', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    const expected: Record<string, unknown>[] = [];
    const handle = connectedHandle(testApp.capture);
    for (const last of [false, true]) {
      const part = last ? 'final' : 'unfinished';
      for (const turnState of KNOWN) {
        call.sendFrame(turnPrompt(WORDS, { last, turnState }));
        expected.push(promptLine(handle, part, turnState, true));
      }
      for (const turnState of UNKNOWN) {
        call.sendFrame({ ...turnPrompt(WORDS, { last }), turnState });
        expected.push(promptLine(handle, part, 'none', true));
      }
      call.sendFrame(turnPrompt(WORDS, { last }));
      expected.push(promptLine(handle, part, 'none', false));
    }
    await flush(call, testApp.scheduler);
    expect(traceLines(testApp.capture)).toEqual(expected);
    expect(call.endReceived(), 'no state ends the call').toBe(false);
    expect(linesWith(testApp.capture, 'relay socket refused')).toBe(0);
    expect(linesWith(testApp.capture, 'relay call ended')).toBe(0);
    expectCleanLog(testApp.capture, [
      ...NUMBER_OF_WORDS,
      WORDS,
      'started',
      'x'.repeat(30),
      LOCAL_VALUES.accountSid,
      LOCAL_VALUES.signingSecret,
    ]);
  });

  it('[F08][T15] no other message has these two fields', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    call.press('5');
    call.interrupt(WORDS);
    call.sendInfo({ name: 'clientSpeaking', value: 'on', turnState: 'start', last: false });
    call.sendFrame({ type: 'other', turnState: 'start', last: true });
    call.platformError('made up');
    await flush(call, testApp.scheduler);
    const lines = traceLines(testApp.capture);
    expect(lines.map(({ relayType }) => relayType)).toEqual([
      'dtmf',
      'interrupt',
      'info',
      'observed',
      'error',
    ]);
    for (const line of lines) {
      expect(line).not.toHaveProperty('part');
      expect(line).not.toHaveProperty('turnState');
    }
  });

  it('[F08][T15] a prompt sent first, before the set-up, is refused as ever, and its line says the two words', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    for (const [last, turnState] of [
      [false, 'start'],
      [true, 'end'],
      [true, 'started'],
      [false, undefined],
    ] as const) {
      const refused = await caller.connect({ sendSetup: false });
      refused.sendFrame(
        turnPrompt(WORDS, { last, ...(turnState === undefined ? {} : { turnState }) }),
      );
      expect(await refused.closed).toEqual({ code: 1008, reason: 'policy violation' });
    }
    const refusal = (part: string, turnState: string): unknown =>
      expect.objectContaining({ relayType: 'prompt', reason: 'not-setup', part, turnState });
    expect(linesOf(testApp.capture, 'relay socket refused')).toEqual([
      refusal('unfinished', 'start'),
      refusal('final', 'end'),
      refusal('final', 'none'),
      refusal('unfinished', 'none'),
    ]);
    expectCleanLog(testApp.capture, [...NUMBER_OF_WORDS, 'started']);
  });

  it('[F08][T15] a final prompt whose state nobody knows is answered as one without a state', async () => {
    const answers: string[][] = [];
    for (const turnState of [undefined, ...UNKNOWN]) {
      const testApp = await voiceTestApp({ env: localVoiceEnv('probe') });
      const caller = callerFor(testApp.origin, LOCAL_VALUES);
      await caller.dial();
      const call = await caller.connect();
      await flush(call, testApp.scheduler);
      call.sendFrame({
        ...turnPrompt('what is the total', { last: true }),
        ...(turnState === undefined ? {} : { turnState }),
      });
      await flush(call, testApp.scheduler);
      answers.push([...call.utterances()]);
    }
    const [plain = [], ...others] = answers;
    expect(plain.length, 'the question is answered').toBeGreaterThan(1);
    for (const other of others) expect(other).toEqual(plain);
  });
});

describe('[T15] what an answered call asks of the platform', () => {
  it.each(['probe', 'full'] as const)(
    '[F08][T15] with the %s flow: prompts that are not final, and the state of the turn with each, right after the setting of speech over a line',
    async (flow) => {
      const testApp = await voiceTestApp({ env: localVoiceEnv(flow) });
      const answer = await callerFor(testApp.origin, LOCAL_VALUES).dial();
      expect(answer.status).toBe(200);
      const attributes = answer.twiml?.attributes ?? {};
      expect(attributes).toMatchObject({ partialPrompts: 'true', includeInPrompt: 'turn-state' });
      const names = Object.keys(attributes);
      const from = names.indexOf('reportInputDuringAgentSpeech');
      expect(from).toBeGreaterThan(-1);
      expect(names.slice(from, from + 4)).toEqual([
        'reportInputDuringAgentSpeech',
        'partialPrompts',
        'includeInPrompt',
        'events',
      ]);
      expect(names).not.toContain('turnDetection');
      expect(names).not.toContain('speechTimeout');
    },
  );
});

describe('[T06] how long a real question waits', () => {
  it.each([
    {
      kind: 'draft',
      timedOut:
        'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.',
    },
    {
      kind: 'withdrawal',
      timedOut:
        'The offer to withdraw timed out. Nothing was sent. Your request was not withdrawn.',
    },
  ] as const)(
    '[T06][F05] a $kind waits 45 seconds from its opening, and not the 120 of the keypad test',
    async ({ kind, timedOut }) => {
      const call = await questionAsked('scripted', kind);
      const { world, party } = call;
      const opened = world.now();
      await playOut(call);
      await world.pass(opened + 44_999 - world.now());
      expect(party.caller.heard(), 'not yet').not.toContain(timedOut);
      await world.pass(1);
      expect(party.caller.heard()).toEqual([timedOut]);
      expect(await party.caller.press('1')).not.toContain('Sending your request.');
      await world.pass(GUARD_MS);
      expectNothingDone(call, 'the time is up');
      expect(answersOf(call)).toEqual([]);
    },
  );
});
