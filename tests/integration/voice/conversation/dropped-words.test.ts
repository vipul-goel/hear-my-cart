import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  aboutItem,
  armReadback,
  coffeeReadback,
  endConversationsAfterEach,
  expectCoffeeCard,
  expectNoCard,
  modelWasAsked,
  press,
  replyWith,
  say,
  spokenAfter,
  wait,
  type Conversation,
} from './conversation-call.js';

/*
 * The wait after speech in a whole call (docs/TRD.md, section 9.4; docs/EDGE_CASES.md, EC-CONS-25;
 * docs/TEST_PLAN.md, T06): after a readback has played to the end, a 1 pressed while the call is
 * still working out a caller utterance sends nothing. The caller is told so and hears the request
 * again, and only a 1 after that reading sends. Otherwise only the words worked out, 7 or the end of
 * the confirmation end the wait.
 *
 * Here the view of the bill goes stale before the caller speaks and comes back while the model
 * answers, so the call drops the words without a word of its own: it never works them out. Each
 * call is a solo demo on the sample basket in which the caller asked to make the coffee one.
 */

endConversationsAfterEach();

/** How long the model takes to answer the caller's later words. */
const MODEL_MS = 1_000;

/** What the caller hears for a 1 pressed in the wait, before the request is read again. */
const NOT_COUNTED = 'Nothing was sent yet. Let me ask again.';

/**
 * The view goes stale, the caller says "actually, remove them", and the view comes back while the
 * model answers. Nothing is said for the words.
 */
async function wordsDropped(conversation: Conversation): Promise<void> {
  conversation.model.answer(
    'actually remove them',
    aboutItem(COFFEE, (ref) => ({ kind: 'removeDraft', ref }), { delayMs: MODEL_MS }),
  );
  conversation.fake.register.setAvailability('stale');
  await say(conversation, 'actually, remove them');
  expect(modelWasAsked(conversation, 'actually, remove them'), 'the words are with the model').toBe(
    true,
  );
  await wait(conversation, MODEL_MS / 2);
  const heard = await spokenAfter(conversation, () => {
    conversation.fake.register.setAvailability(null);
  });
  expect(heard, 'what the caller hears for the dropped words').toEqual([]);
}

describe('[T06] words the call dropped while the model answered, in a whole call', () => {
  it('[T06] after the readback, a 1 while the model still answers the caller: no card, the line and the request again, and nothing more for the words when the answer comes (EC-CONS-25)', async () => {
    const conversation = await coffeeReadback();
    const readback = await armReadback(conversation, COFFEE);
    conversation.model.answer(
      'wait the filter one',
      replyWith({ kind: 'unsupported' }, { delayMs: MODEL_MS }),
    );
    await say(conversation, 'wait, the filter one');
    expect(
      modelWasAsked(conversation, 'wait, the filter one'),
      'the words are with the model',
    ).toBe(true);
    const told = await spokenAfter(conversation, async () => {
      await press(conversation, '1');
      await wait(conversation, MODEL_MS);
    });
    expectNoCard(conversation, 'a 1 while the model answers sends nothing');
    expect(told, 'what the caller hears for a 1 in the wait').toEqual([NOT_COUNTED, readback.text]);
  });

  it('[T06] after the readback, the caller speaks and the view of the bill comes back while the model answers: the first 1 sends no card and has the request read again, a 1 over that reading sends none, and the first 1 after it sends one card', async () => {
    const conversation = await coffeeReadback();
    const readback = await armReadback(conversation, COFFEE);
    await wordsDropped(conversation);

    const told = await spokenAfter(conversation, () => press(conversation, '1'));
    expectNoCard(conversation, 'a 1 after the dropped words sends no card');
    expect(told, 'what the caller hears for the first 1').toEqual([NOT_COUNTED, readback.text]);
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 over the new reading sends no card');

    await armReadback(conversation, COFFEE);
    expectNoCard(conversation, 'neither 1 counts later');
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });
});
