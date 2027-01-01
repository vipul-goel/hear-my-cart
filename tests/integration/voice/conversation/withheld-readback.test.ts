import {
  MAX_UTTERANCE_LENGTH,
  redactForModel,
  type FakeIntentProvider,
  type FakeIntentStep,
  type IntentContext,
} from '@hear-my-cart/server/ai';
import type { CallHandle } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import { linesOfTheReading } from '../../../../apps/server/src/voice/dialog/reading/in-log/test-support.js';
import { createFakeFacades, type FakeFacades } from '../../../support/fake-facade/index.js';
import {
  createScriptedVoiceApp,
  type ScriptedVoiceApp,
} from '../../../support/mock-relay-caller/index.js';
import {
  DIGIT_CALL_SID,
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  expectCleanLog,
  flush,
  localVoiceEnv,
  watchLog,
} from '../voice-call.js';
import {
  COFFEE,
  MAKE_COFFEE_ONE,
  SPOKEN_SO_FAR,
  aboutItem,
  armReadback,
  conversationOver,
  draftsMade,
  drain,
  expectCoffeeCard,
  expectEveryDraftReadBack,
  expectNoCard,
  expectOneCard,
  expectReadback,
  finishSpeech,
  hearTheBill,
  latestReadback,
  press,
  say,
  spokenAfter,
  wait,
  type Conversation,
  type ModelReply,
  type TestModel,
} from './conversation-call.js';

/*
 * No readback while the call cannot check the bill, in a whole staffed call (docs/FEATURES.md, F07
 * and section 6.5; docs/TEST_PLAN.md, T13 and T06): the real signed webhook and relay socket, the
 * real call session and the full call flow, over fake facades that already hold the link to a
 * lane's basket, so that 2 at the welcome connects the call at once. The basket is the sample one:
 * instant coffee two, rice one, bread one, tea one. The call reads it aloud by itself then, and the
 * caller hears that out: nothing on the bill changes after that, so nothing more of it is read.
 *
 * While the view of the bill is stale, or has a gap in the register's events, no reading of a
 * request is said. In its place the caller hears one fixed line, word for word. That line is not a
 * reading: a 1 after it sends no card and gets the line with the keys. Once the view is whole, 7 reads the
 * request in full, and one fresh 1 after that reading sends exactly one card. Each test pins the
 * whole list of what the caller heard while the view was not available: when the source turned
 * stale, it starts with the feed-loss notice, which the call says by itself; for a gap it has none.
 *
 * A readback counts as played only when the test says so through the call's scripted playback
 * tracker. After each test every call is hung up and checked: every draft was read back in full
 * after it was made, every utterance the call sent the model had a reply, and no log line holds
 * what the caller said or any other value of the call.
 */

/**
 * The line said in place of a reading while the bill cannot be checked, word for word, and as it is
 * in answer to a key that did nothing.
 */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

/** Said by itself, once, as the register's source turns stale, word for word. */
const FEED_LOSS = 'There is a connection problem. I cannot give current bill details right now.';

/** The two reasons the call's view of the bill is not available. */
const UNAVAILABLE_REASONS = ['stale', 'gap'] as const;

/* ------------------------------------------------------------------------------------------ *
 * A staffed call
 * ------------------------------------------------------------------------------------------ */

const apps = new Set<ScriptedVoiceApp>();
const conversations: Conversation[] = [];

afterEach(async () => {
  closeCallers();
  const ended = conversations.splice(0);
  await Promise.all([...apps].map((app) => app.close()));
  apps.clear();
  try {
    for (const conversation of ended) {
      expect(
        conversation.model.unanswered,
        'every utterance the call sent to the model had a reply in the test',
      ).toEqual([]);
      expectEveryDraftReadBack(conversation);
      // It fails when a line of the reading was sent between a question and its yes.
      linesOfTheReading(conversation.app.capture.records(), conversation.handle);
      expectCleanLog(conversation.app.capture, [
        ...conversation.said.filter((text) => text.length > 3),
        SPOKEN_SO_FAR,
        conversation.relayToken,
        DIGIT_CALL_SID,
        LOCAL_VALUES.accountSid,
        LOCAL_VALUES.signingSecret,
      ]);
    }
  } finally {
    // The strict keypad check of every app this test created, after the apps have closed.
    checkWatchedLogs();
  }
});

function wordsOf(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const UNAVAILABLE: FakeIntentStep = { kind: 'failure', failure: 'unavailable' };

/**
 * Puts the test's replies in front of the app's provider. Each reply is built from the context of
 * the question and queued just before the provider takes it, so the step queued is the step this
 * question gets. A question with no reply is answered as unavailable and fails the test afterwards.
 */
function scriptModel(intents: FakeIntentProvider): TestModel {
  const replies = new Map<string, ModelReply>();
  const contexts: IntentContext[] = [];
  const unanswered: string[] = [];
  let fallback: ModelReply | null = null;

  const propose = intents.propose.bind(intents);
  intents.propose = (context, signal) => {
    contexts.push(context);
    const reply = replies.get(wordsOf(context.utterance)) ?? fallback;
    if (reply === null) unanswered.push(context.utterance);
    intents.clearScript();
    intents.script(context.utterance, reply === null ? UNAVAILABLE : reply(context));
    return propose(context, signal);
  };

  return {
    answer(utterance, reply) {
      replies.set(wordsOf(redactForModel(utterance, MAX_UTTERANCE_LENGTH)), reply);
    },
    answerEverything(reply) {
      fallback = reply;
    },
    contexts,
    unanswered,
    get calls() {
      return intents.calls;
    },
  };
}

/**
 * Dials the test app running the full conversation over facades linked to a lane's basket, hears
 * the welcome out and presses 2, which connects the call to that basket at once.
 */
async function staffedConversation(): Promise<Conversation> {
  const fakes: { readonly fake: FakeFacades; readonly handle: CallHandle }[] = [];
  const app = await createScriptedVoiceApp({
    env: localVoiceEnv('full'),
    facades: (handle, scheduler) => {
      const fake = createFakeFacades({ clock: scheduler, call: handle, start: 'linked' });
      fakes.push({ fake, handle });
      return fake;
    },
  });
  apps.add(app);
  watchLog(app.capture);
  const model = scriptModel(app.intents);

  const caller = callerFor(app.origin, LOCAL_VALUES, { callSid: DIGIT_CALL_SID });
  const answer = await caller.dial();
  const relayToken = answer.twiml?.relayToken;
  if (relayToken === undefined || relayToken === null) {
    throw new Error('The call was not answered with a relay token.');
  }
  const relay = await caller.connect();
  await flush(relay, app.scheduler);

  const [made] = fakes;
  const [tracker] = app.trackers();
  if (made === undefined || fakes.length !== 1) {
    throw new Error('The connected call did not get one set of fake facades.');
  }
  if (tracker === undefined) throw new Error('The connected call has no playback tracker.');
  const conversation = conversationOver({
    app,
    relay,
    ...made,
    tracker,
    model,
    relayToken,
    readNoMore: null,
  });
  conversations.push(conversation);

  finishSpeech(conversation);
  await press(conversation, '2');
  await hearTheBill(conversation);
  return conversation;
}

/** Everything the caller heard after the first `mark` lines, whatever read or said it. */
function heardSince(conversation: Conversation, mark: number): string[] {
  return conversation.everyLine().slice(mark);
}

/* ------------------------------------------------------------------------------------------ *
 * Tests
 * ------------------------------------------------------------------------------------------ */

describe('[T13] no readback while the call cannot check the bill, in a whole staffed call', () => {
  it.each(UNAVAILABLE_REASONS)(
    '[T13] [T06] after the readback is heard to the end the view of the bill is %s: 7 gives only the line that the request cannot be read back, a 1 after that line sends no card and gets the line with the keys, and once the view is whole 7 reads the request in full and one fresh 1 sends one card',
    async (reason) => {
      const conversation = await staffedConversation();
      conversation.model.answer(
        MAKE_COFFEE_ONE,
        aboutItem(COFFEE, (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
      );
      await say(conversation, MAKE_COFFEE_ONE);
      expect(draftsMade(conversation.fake), 'one draft is made').toHaveLength(1);
      const readback = latestReadback(conversation, COFFEE).text;
      expectReadback(readback, { item: COFFEE, counts: ['two', 'one'] });
      await armReadback(conversation, COFFEE);

      const mark = conversation.everyLine().length;
      const notice = reason === 'stale' ? [FEED_LOSS] : [];
      conversation.fake.register.setAvailability(reason);
      const forSeven = await spokenAfter(conversation, () => press(conversation, '7'));
      expect(forSeven, 'the notice of a stale source, then what 7 says').toEqual([
        ...notice,
        WITHHELD,
      ]);
      // The caller hears the line to the end: it is not a reading, so the next 1 is not fresh.
      finishSpeech(conversation);
      await wait(conversation, conversation.timing.consentGuardMs);
      const forOne = await spokenAfter(conversation, () => press(conversation, '1'));
      expectNoCard(conversation, 'a 1 after the line sends no card');
      expect(forOne, 'what the 1 gets').toEqual([WITHHELD_WITH_KEYS]);
      expect(
        heardSince(conversation, mark),
        'everything heard while the bill could not be checked',
      ).toEqual([...notice, WITHHELD, WITHHELD_WITH_KEYS]);

      const reread = await spokenAfter(conversation, async () => {
        conversation.fake.register.setAvailability(null);
        await press(conversation, '7');
      });
      expect(reread, 'what 7 says once the bill can be checked again').toEqual([readback]);
      await armReadback(conversation, COFFEE);
      await press(conversation, '1');
      await drain(conversation);
      expectCoffeeCard(conversation);
    },
  );

  it('[T13] [T06] a removal chosen in the keypad menu, with the view of the bill gone stale before its readback is sent: the line takes the place of the first reading, a 1 sends no card and gets the line with the keys, and once the view is whole 7 reads the removal in full and one fresh 1 sends one card', async () => {
    const conversation = await staffedConversation();
    await press(conversation, '#');
    await drain(conversation);
    await press(conversation, '1');
    await drain(conversation);

    // 2 removes the item: the server makes the draft and queues its readback, which is sent only
    // when the server's time moves on. The view goes stale before it does.
    const mark = conversation.everyLine().length;
    conversation.call.press('2');
    await conversation.call.sync();
    expect(draftsMade(conversation.fake), 'one draft is made').toHaveLength(1);
    expect(heardSince(conversation, mark), 'what was sent before the view went stale').toEqual([]);
    conversation.fake.register.setAvailability('stale');
    await drain(conversation);
    expect(heardSince(conversation, mark), 'the notice, then the first reading').toEqual([
      FEED_LOSS,
      WITHHELD,
    ]);

    const forOne = await spokenAfter(conversation, () => press(conversation, '1'));
    expectNoCard(conversation, 'a 1 after the line sends no card');
    expect(forOne, 'what the 1 gets').toEqual([WITHHELD_WITH_KEYS]);
    expect(
      heardSince(conversation, mark),
      'everything heard while the bill could not be checked',
    ).toEqual([FEED_LOSS, WITHHELD, WITHHELD_WITH_KEYS]);

    const reread = await spokenAfter(conversation, async () => {
      conversation.fake.register.setAvailability(null);
      await press(conversation, '7');
    });
    expect(reread, 'what 7 says once the bill can be checked again').toHaveLength(1);
    expectReadback(reread[0] ?? '', { item: COFFEE, counts: ['two'] });
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    await drain(conversation);
    expectOneCard(conversation, { sku: 'COF-I', kind: 'remove', proposedQuantity: 0 });
  });
});
