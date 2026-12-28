import { estimatedSpeakingMs } from '@hear-my-cart/server/voice/dialog';
import { describe, expect, it } from 'vitest';

import {
  MONEY,
  callsOf,
  dialIn,
  drain,
  endConversationsAfterEach,
  finishSpeech,
  keyNamed,
  press,
  say,
  spokenAfter,
  wait,
  wholeWords,
  type Conversation,
} from './conversation-call.js';

/*
 * The welcome menu of a whole call, before any mode is chosen (docs/FEATURES.md, F01 and section
 * 6.2; docs/TEST_PLAN.md, T01): it offers two words to say. 1 starts a solo demo, 2 a staffed
 * checkout and 0 repeats the choices. Any other key gets the fixed prompt for a key with no action.
 * Speech is never sent to the language model, and nothing about a basket is said. With no choice,
 * the menu is repeated after 8 seconds of silence, the second time with 1 and 2 named, and after
 * two unanswered repeats the call says goodbye and ends.
 */

endConversationsAfterEach();

/** Every item of the catalog, as the call names items. */
const ITEMS = ['coffee', 'rice', 'bread', 'tea'] as const;

/** Fails if what was said names an item or states an amount. */
function expectNothingDisclosed(spoken: readonly string[], what: string): void {
  const text = spoken.join(' ');
  for (const item of ITEMS) {
    expect(text, `${what} names no item`).not.toMatch(wholeWords(item));
  }
  expect(text, `${what} states no amount`).not.toMatch(MONEY);
}

/**
 * When lines queued together at `queuedAt` are estimated to have been said, one after the other:
 * each starts when the line before it ends.
 */
function estimatedEnd(lines: readonly string[], queuedAt: number): number {
  return lines.reduce((end, line) => end + estimatedSpeakingMs(line), queuedAt);
}

/** Lets the server's time move on to the moment `at`, on the app's fake scheduler. */
async function waitUntil(conversation: Conversation, at: number): Promise<void> {
  const ms = at - conversation.app.scheduler.now();
  if (ms < 0) throw new Error('That moment has already passed.');
  await wait(conversation, ms);
}

/**
 * Fails unless no mode was chosen: no solo demo started, no pairing step was taken, and nothing was
 * drafted or sent. The one call allowed is the close of the query facade once the call is over.
 */
function expectNoModeChosen(conversation: Conversation): void {
  expect(
    conversation.fake.calls.filter((call) => call.method !== 'query.close'),
    'no mode is chosen',
  ).toEqual([]);
}

describe('[T01] the welcome menu of a whole call', () => {
  it('[T01] speech at the welcome is never sent to the language model, gets the fixed prompt and discloses nothing (EC-PAIR-01)', async () => {
    const conversation = await dialIn();
    expect(conversation.call.utterances().length, 'the welcome is spoken').toBeGreaterThan(0);
    expectNothingDisclosed(conversation.call.utterances(), 'the welcome');

    const spoken = await spokenAfter(conversation, () =>
      say(conversation, 'How many coffees are on my bill?'),
    );
    expect(conversation.model.calls, 'no request to the language model').toBe(0);
    expect(spoken.join(' ').trim(), 'the caller hears the fixed prompt').not.toBe('');
    expectNothingDisclosed(spoken, 'the reply to speech at the welcome');
    expectNoModeChosen(conversation);
  });

  it.each(['5', '3', '#'])(
    '[T01] the key %s at the welcome gets the fixed prompt that points to 0, chooses no mode and discloses nothing (EC-PAIR-32)',
    async (key) => {
      const conversation = await dialIn();
      finishSpeech(conversation);
      const spoken = await spokenAfter(conversation, () => press(conversation, key));
      expect(spoken.join(' '), 'the fixed prompt points to 0').toMatch(keyNamed('0'));
      expectNothingDisclosed(spoken, `the reply to the key ${key}`);
      expectNoModeChosen(conversation);
      expect(conversation.model.calls).toBe(0);

      // The call is still at the welcome menu: once the prompt has played, 1 starts the solo demo.
      finishSpeech(conversation);
      await press(conversation, '1');
      expect(callsOf(conversation.fake, 'session.startSolo').map((call) => call.result.ok)).toEqual(
        [true],
      );
    },
  );

  it('[T01] 0 at the welcome repeats the choices, the words demo and code, and chooses no mode (EC-PAIR-02)', async () => {
    const conversation = await dialIn();
    finishSpeech(conversation);
    const spoken = await spokenAfter(conversation, () => press(conversation, '0'));
    const choices = spoken.join(' ');
    expect(choices, 'the choices offer the demo').toMatch(wholeWords('say demo'));
    expect(choices, 'the choices offer a code').toMatch(wholeWords('say code'));
    expect(choices, 'the choices name no key').not.toMatch(/\p{N}/u);
    expectNothingDisclosed(spoken, 'the choices');
    expectNoModeChosen(conversation);
  });

  /*
   * The silence is counted from the estimated end of the menu's speech, because a call flow cannot
   * observe playback. Each line the caller heard is estimated from its text with
   * `estimatedSpeakingMs`, starting when it was queued or when the line queued before it ends,
   * whichever is later. Time is the app's fake scheduler, which is also its clock. Hearing a line
   * out (`finishSpeech`) changes none of this; it only models the caller listening.
   */
  it('[T01] with no choice the menu is repeated after 8 seconds of silence, and after two unanswered repeats the call says goodbye and ends (EC-PAIR-33)', async () => {
    const conversation = await dialIn();
    const { call } = conversation;
    const { scheduler } = conversation.app;
    const repeatMs = conversation.timing.welcomeRepeatMs;
    expect(repeatMs, 'the documented default').toBe(8000);

    // The welcome was queued as the call connected, and no time has passed since.
    let heard = call.utterances().length;
    let speechEnds = estimatedEnd(call.utterances(), scheduler.now());
    expect(speechEnds, 'the welcome takes time to say').toBeGreaterThan(scheduler.now());

    for (const repeat of ['first', 'second']) {
      finishSpeech(conversation);
      await waitUntil(conversation, speechEnds + repeatMs - 1);
      expect(call.utterances(), `no ${repeat} repeat before 8 seconds of silence`).toHaveLength(
        heard,
      );
      await wait(conversation, 1);
      const lines = call.utterances().slice(heard);
      const repeated = lines.join(' ');
      expect(repeated, `the ${repeat} repeat offers the demo`).toMatch(wholeWords('say demo'));
      expect(repeated, `the ${repeat} repeat offers a code`).toMatch(wholeWords('say code'));
      if (repeat === 'first') {
        expect(repeated, 'the first repeat names no key').not.toMatch(/\p{N}/u);
      } else {
        expect(repeated, 'the second repeat names 1').toMatch(keyNamed('1'));
        expect(repeated, 'the second repeat names 2').toMatch(keyNamed('2'));
      }
      expect(call.endReceived(), `the call goes on after the ${repeat} repeat`).toBe(false);
      heard = call.utterances().length;
      speechEnds = estimatedEnd(lines, scheduler.now());
    }

    finishSpeech(conversation);
    await waitUntil(conversation, speechEnds + repeatMs - 1);
    expect(call.utterances(), 'nothing more before 8 seconds of silence').toHaveLength(heard);
    expect(call.endReceived()).toBe(false);
    await wait(conversation, 1);
    const goodbye = call.utterances().slice(heard);
    expect(goodbye.length, 'the call says goodbye').toBeGreaterThan(0);

    // The caller hears the goodbye out; the call may end as soon as it is said, or once it played.
    finishSpeech(conversation);
    await waitUntil(conversation, estimatedEnd(goodbye, scheduler.now()));
    await drain(conversation);
    expect(call.endReceived(), 'and ends').toBe(true);
    expect(await call.closed).toMatchObject({ code: 1000 });
    expectNoModeChosen(conversation);
    expect(conversation.model.calls).toBe(0);
  });
});
