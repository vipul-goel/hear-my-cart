import { REPLAY_HOLD_LIMIT_MS } from '@hear-my-cart/server/voice/session';
import { afterEach, describe, expect, it } from 'vitest';

import {
  createScriptedVoiceApp,
  type RelayCall,
  type ScriptedVoiceApp,
} from '../../support/mock-relay-caller/index.js';
import {
  COFFEE,
  bargeIn,
  coffeeReadback,
  currentDraftId,
  endConversationsAfterEach,
  expectNoCard,
  latestReadback,
  press,
  wait,
  type Conversation,
} from './conversation/conversation-call.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  flush,
  linesWith,
  localVoiceEnv,
  watchLog,
} from './voice-call.js';

/*
 * The keypad test flow (VOICE_FLOW=probe) after three readings of its message were cut off
 * (docs/twilio-setup.md; docs/TEST_PLAN.md, T06). A test call has no keypad menu, so its line names
 * none: only the two keys that do something there. The lines of the full conversation at the same
 * moment name the menu, as before.
 *
 * Both run over the real signed webhook and relay socket, with the scripted playback tracker.
 * Nothing here is evidence for a live call.
 */

/** Said once the third reading in a row was cut off, word for word, with speech on or paused. */
const STOPPED =
  'The message was interrupted three times, so nothing was sent. Press 7 to hear the message again, or 2 to cancel the keypad test.';
/** Any line about three readings that were cut off. */
const STOPPED_AT_ALL = /interrupted three times/i;
const NAMES_THE_MENU = /\bhash\b|\bmenu\b/i;

const CONSENT_LOG = 'consent was given';

const apps = new Set<ScriptedVoiceApp>();

afterEach(async () => {
  closeCallers();
  await Promise.all([...apps].map((app) => app.close()));
  apps.clear();
  checkWatchedLogs();
});

endConversationsAfterEach();

interface KeypadTest {
  readonly app: ScriptedVoiceApp;
  readonly call: RelayCall;
  /** The message of the test as it was first read. */
  readonly message: string;
}

/** A test call on which the message of the keypad test is being read for the first time. */
async function keypadTest(): Promise<KeypadTest> {
  const app = await createScriptedVoiceApp({ env: localVoiceEnv('probe') });
  apps.add(app);
  watchLog(app.capture);
  const caller = callerFor(app.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
  await caller.dial();
  const call = await caller.connect();
  await flush(call, app.scheduler);
  call.say('what is the total for the pineapple marmalade');
  await flush(call, app.scheduler);
  const message = call.utterances().at(-1);
  if (message === undefined) throw new Error('The message of the keypad test was not read.');
  expect(message, 'the message of the keypad test').toMatch(/\bkeypad test\b/i);
  return { app, call, message };
}

/** The caller cuts the reading off and says no words, and the call has waited for them. */
async function cutOff({ app, call }: KeypadTest): Promise<void> {
  call.interrupt('This is a');
  await flush(
    call,
    app.scheduler,
    Math.max(REPLAY_HOLD_LIMIT_MS, app.config.timing.alertQuietMs) + app.config.timing.coalesceMs,
  );
}

/** Three readings in a row are cut off. Each of the first two brings a new one. */
async function cutOffThreeTimes(test: KeypadTest): Promise<void> {
  const before = test.call.heard(test.message);
  for (const time of [1, 2]) {
    await cutOff(test);
    expect(test.call.heard(test.message), `readings after cut ${String(time)}`).toBe(before + time);
    expect(test.call.utterances().join(' ')).not.toMatch(STOPPED_AT_ALL);
  }
  await cutOff(test);
  expect(test.call.heard(test.message), 'no further reading').toBe(before + 2);
}

const consents = ({ app }: KeypadTest): number => linesWith(app.capture, CONSENT_LOG);

/** The reading sent last is heard to its end, and the guard window passes. */
async function hearOut({ app, call, message }: KeypadTest): Promise<void> {
  const [tracker] = app.trackers();
  const reading = tracker
    ?.sent()
    .filter(({ text }) => text === message)
    .at(-1);
  if (tracker === undefined || reading === undefined) throw new Error('No message was read.');
  tracker.finish(reading.id);
  await flush(call, app.scheduler, app.config.timing.consentGuardMs);
}

describe('[T06] the keypad test after three interrupted readings', () => {
  it.each([
    ['with speech on', false],
    ['while speech is paused', true],
  ] as const)(
    '[T06] %s: it says so once, names 7 and 2 and no keypad menu, and nothing was sent',
    async (_when, paused) => {
      const test = await keypadTest();
      if (paused) {
        test.call.press('*');
        await flush(test.call, test.app.scheduler);
        expect(test.call.utterances().at(-1), 'a new reading').toBe(test.message);
      }
      await cutOffThreeTimes(test);
      const said = test.call.utterances().filter((line) => STOPPED_AT_ALL.test(line));
      expect(said).toEqual([STOPPED]);
      expect(test.call.utterances().at(-1)).toBe(STOPPED);
      expect(test.call.utterances().join(' ')).not.toMatch(NAMES_THE_MENU);
      expect(consents(test)).toBe(0);
      expect(test.call.endReceived()).toBe(false);
    },
  );

  it('[T06] each key that the line names does what it says: 7 reads the message again, and only a fresh 1 after that counts', async () => {
    const test = await keypadTest();
    await cutOffThreeTimes(test);
    test.call.press('1');
    await flush(test.call, test.app.scheduler, test.app.config.timing.coalesceMs);
    expect(consents(test), 'a 1 once the readings stopped').toBe(0);

    test.call.press('7');
    await flush(test.call, test.app.scheduler);
    expect(test.call.heard(test.message)).toBe(4);
    expect(test.call.utterances().at(-1)).toBe(test.message);
    test.call.press('1');
    await flush(test.call, test.app.scheduler, test.app.config.timing.coalesceMs);
    expect(consents(test), 'a 1 over the new reading').toBe(0);
    await hearOut(test);
    expect(consents(test), 'hearing it').toBe(0);
    test.call.press('1');
    await flush(test.call, test.app.scheduler);
    expect(consents(test), 'a fresh 1').toBe(1);
    expect(test.call.heard(STOPPED)).toBe(1);
  });

  it('[T06] each key that the line names does what it says: 2 cancels the keypad test and ends the call, with nothing sent', async () => {
    const test = await keypadTest();
    await cutOffThreeTimes(test);
    test.call.press('2');
    await flush(test.call, test.app.scheduler);
    expect(test.call.endReceived()).toBe(true);
    expect(consents(test)).toBe(0);
    await test.call.closed;
  });

  it('[T06] the hash key, which the line does not name, does nothing', async () => {
    const test = await keypadTest();
    await cutOffThreeTimes(test);
    const said = test.call.utterances().length;
    test.call.press('#');
    await flush(test.call, test.app.scheduler, 5_000);
    expect(test.call.utterances().slice(said)).toEqual([]);
    expect(test.call.endReceived()).toBe(false);
    expect(consents(test)).toBe(0);
  });
});

describe('[T06] the full conversation after three interrupted readings', () => {
  /** The reading that plays is cut off three times. Gives every line about that. */
  async function stoppedLines(conversation: Conversation): Promise<string[]> {
    const { timing } = conversation;
    for (let times = 0; times < 3; times += 1) {
      await wait(conversation, 100);
      bargeIn(conversation);
      await wait(
        conversation,
        Math.max(REPLAY_HOLD_LIMIT_MS, timing.alertQuietMs) + timing.coalesceMs,
      );
    }
    expectNoCard(conversation);
    return conversation.call.utterances().filter((line) => STOPPED_AT_ALL.test(line));
  }

  it('[T06] with speech on its line keeps its words, the keypad menu among them (EC-CONS-23)', async () => {
    const conversation = await coffeeReadback();
    expect(await stoppedLines(conversation)).toEqual([
      'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
    ]);
  });

  it('[T06][T12] while speech is paused its line keeps its words, the keypad menu among them (EC-CONS-23)', async () => {
    const conversation = await coffeeReadback();
    // Star ends the request. The keypad menu makes a new one: the removal of its first item.
    await press(conversation, '*');
    await wait(conversation, 3_000);
    await press(conversation, '#');
    await press(conversation, '1');
    await press(conversation, '2');
    expect(conversation.call.utterances().at(-1), 'the new request').toMatch(
      /remove this item from the bill\? Press 1 for yes, 2 for no\.$/,
    );
    expect(await stoppedLines(conversation)).toEqual([
      'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
    ]);

    // The request still waits: with speech on again, 7 reads the same question in full.
    const waiting = currentDraftId(conversation.fake);
    await press(conversation, '*');
    await wait(conversation, 3_000);
    await press(conversation, '7');
    expect(latestReadback(conversation, COFFEE).text).toMatch(/remove this item from the bill\?/);
    expect(currentDraftId(conversation.fake)).toBe(waiting);
    expectNoCard(conversation);
  });
});
