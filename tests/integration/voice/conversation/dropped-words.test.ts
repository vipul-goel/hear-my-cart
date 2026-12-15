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
 * still working out a caller utterance sends nothing, and the caller is told so. The first 1 ends
 * the wait, so the next fresh 1 sends. Otherwise only the words worked out, 7 or the end of the
 * confirmation end the wait.
 *
 * Here the view of the bill goes stale before the caller speaks and comes back while the model
 * answers, so the call drops the words without a word of its own: it never works them out. Each
 * call is a solo demo on the sample basket in which the caller asked to make the coffee one.
 */

endConversationsAfterEach();

/** How long the model takes to answer the caller's later words. */
const MODEL_MS = 1_000;

/**
 * What the caller hears for a 1 pressed in the wait: in a call where the model is still answering
 * the caller's words when the 1 comes (EC-CONS-25 as written), and nothing is sent.
 */
async function heldLine(): Promise<string> {
  const conversation = await coffeeReadback();
  await armReadback(conversation, COFFEE);
  conversation.model.answer(
    'wait the filter one',
    replyWith({ kind: 'unsupported' }, { delayMs: MODEL_MS }),
  );
  await say(conversation, 'wait, the filter one');
  expect(modelWasAsked(conversation, 'wait, the filter one'), 'the words are with the model').toBe(
    true,
  );
  const told = await spokenAfter(conversation, () => press(conversation, '1'));
  expectNoCard(conversation, 'a 1 while the model answers sends nothing');
  expect(told, 'what the caller hears for a 1 in the wait').toHaveLength(1);
  const [line] = told;
  if (line === undefined) throw new Error('Nothing was said for the 1.');
  return line;
}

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
  it('[T06] after the readback, the caller speaks and the view of the bill comes back while the model answers: the first 1 sends no card and gets the line for a held 1, and the next fresh 1 sends one card', async () => {
    const held = await heldLine();

    const conversation = await coffeeReadback();
    await armReadback(conversation, COFFEE);
    await wordsDropped(conversation);

    const told = await spokenAfter(conversation, () => press(conversation, '1'));
    expectNoCard(conversation, 'a 1 after the dropped words sends no card');
    expect(told, 'what the caller hears for the first 1').toEqual([held]);

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });
});
