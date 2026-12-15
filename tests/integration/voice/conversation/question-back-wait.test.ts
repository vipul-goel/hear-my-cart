import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  aboutItem,
  armReadback,
  callsOf,
  coffeeReadback,
  dialIn,
  drain,
  endConversationsAfterEach,
  expectCoffeeCard,
  expectNoCard,
  expectOneCard,
  press,
  say,
  spokenAfter,
  startSolo,
  timesOut,
  type Conversation,
} from './conversation-call.js';

/*
 * The wait after a question back and after the recovery prompt, in a whole call (docs/TRD.md,
 * section 9.4; docs/EDGE_CASES.md, EC-CONS-25; docs/TEST_PLAN.md, T06): once a readback or a
 * withdraw offer has played to the end, words the call answers with a question back or with the
 * recovery prompt are not worked out yet. A 1 pressed then sends or withdraws nothing, and the
 * caller hears which request is still waiting; the next fresh 1 sends or withdraws once. While
 * the request waits, the recovery prompt offers only the keys that act.
 *
 * Each call is a solo demo on the sample basket: instant coffee 2, rice 1, bread 1 and tea 1.
 */

endConversationsAfterEach();

/** The line for a 1 the call did not count while a request read back waits. */
function heldDraft(item: string): string {
  return `That 1 did not count, because you had just spoken. Nothing was sent. Your request for ${item} is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.`;
}

/** The line for a 1 the call did not count while the offer to withdraw waits. */
function heldOffer(item: string): string {
  return `That 1 did not count, because you had just spoken. Nothing was sent. The offer to withdraw your request for ${item} is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.`;
}

const HOW_MANY = 'How many should remain?';

/** The recovery prompt while a request read back waits, armed. */
const RECOVERY_WHILE_ARMED =
  "Sorry, I didn't catch that. Press 7 to hear your request again, or 2 to cancel it.";

/** The question which coffee is meant: no document fixes the order of the two. */
const WHICH_COFFEE: readonly string[] = [
  'Which coffee do you mean: instant coffee or filter coffee?',
  'Which coffee do you mean: filter coffee or instant coffee?',
];

/** The withdrawals the fake accepted. */
function withdrawals(conversation: Conversation): unknown[] {
  return callsOf(conversation.fake, 'request.withdraw').filter((call) => call.result.ok);
}

/**
 * A solo call with filter coffee scanned, so both coffees are on the bill, in which the removal of
 * the bread was read back and sent by a fresh 1. Then 6 gives its status and the offer to withdraw
 * it, which is heard to the end.
 */
async function breadOfferHeard(): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  conversation.fake.register.scan('COF-F');
  await drain(conversation);
  conversation.model.answer(
    'remove the bread',
    aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref })),
  );
  await say(conversation, 'remove the bread');
  await armReadback(conversation, 'bread');
  await press(conversation, '1');
  expectOneCard(conversation, { sku: 'BRD', kind: 'remove', proposedQuantity: 0 });
  await drain(conversation);
  await press(conversation, '6');
  const offer = await armReadback(conversation, 'bread');
  expect(offer.text, 'what was heard to the end is the offer to withdraw').toMatch(/\bwithdraw\b/i);
  return conversation;
}

describe('[T06] after a question back or the recovery prompt, a 1 waits, in a whole call', () => {
  it('[T06] the removal of the tea heard to the end; "take some of the coffee off" gets "How many should remain?"; a 1 sends no card and the caller hears that the request for tea is still waiting; the next fresh 1 sends one card, the tea removal', async () => {
    const conversation = await dialIn();
    await startSolo(conversation);
    conversation.model.answer(
      'remove the tea',
      aboutItem('tea', (ref) => ({ kind: 'removeDraft', ref })),
    );
    await say(conversation, 'remove the tea');
    await armReadback(conversation, 'tea');
    conversation.model.answer(
      'take some of the coffee off',
      aboutItem(COFFEE, (ref) => ({ kind: 'relativeQuantityDraft', ref, delta: -1 })),
    );

    const asked = await spokenAfter(conversation, () =>
      say(conversation, 'take some of the coffee off'),
    );
    expect(asked, 'the question back').toEqual([HOW_MANY]);

    const told = await spokenAfter(conversation, () => press(conversation, '1'));
    expectNoCard(conversation, 'a 1 after the question sends no card');
    expect(told, 'what the caller hears for the first 1').toEqual([heldDraft('tea')]);

    await armReadback(conversation, 'tea');
    await press(conversation, '1');
    expectOneCard(conversation, { sku: 'TEA', kind: 'remove', proposedQuantity: 0 });
  });

  it(`[T06] instant coffee from two to one heard to the end; "actually, make it three" and the model times out: the caller hears "Sorry, I didn't catch that. Press 7 to hear your request again, or 2 to cancel it."; a 1 sends no card and the caller hears that the request for instant coffee is still waiting; the next fresh 1 sends one card, coffee two to one`, async () => {
    const conversation = await coffeeReadback();
    await armReadback(conversation, COFFEE);
    conversation.model.answer('actually, make it three', timesOut(conversation.timing));

    const heard = await spokenAfter(conversation, () =>
      say(conversation, 'actually, make it three'),
    );
    expect.soft(heard, 'the recovery prompt').toEqual([RECOVERY_WHILE_ARMED]);

    const told = await spokenAfter(conversation, () => press(conversation, '1'));
    expectNoCard(conversation, 'a 1 after the recovery prompt sends no card');
    expect(told, 'what the caller hears for the first 1').toEqual([heldDraft(COFFEE)]);

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  it('[T06] the offer to withdraw the bread request heard to the end; "how much is the coffee" with both coffees on the bill gets the question which coffee; a 1 withdraws nothing and the caller hears that the offer to withdraw the request for bread is still waiting; the next fresh 1 withdraws the request once', async () => {
    const conversation = await breadOfferHeard();
    const open = conversation.fake.request.open();
    if (open === null) throw new Error('No request is open.');
    conversation.model.answer(
      'how much is the coffee',
      aboutItem(COFFEE, (ref) => ({ kind: 'query', field: 'linePrice', ref })),
    );

    const asked = await spokenAfter(conversation, () =>
      say(conversation, 'how much is the coffee'),
    );
    expect(asked, 'one line for the question').toHaveLength(1);
    expect(WHICH_COFFEE, 'the question back').toContain(asked[0]);

    const told = await spokenAfter(conversation, () => press(conversation, '1'));
    expect(withdrawals(conversation), 'what the first 1 withdraws').toEqual([]);
    expect(conversation.fake.request.open()?.requestId, 'the request is still open').toBe(
      open.requestId,
    );
    expect(told, 'what the caller hears for the first 1').toEqual([heldOffer('bread')]);

    await armReadback(conversation, 'bread');
    await press(conversation, '1');
    expect(withdrawals(conversation), 'withdrawals').toHaveLength(1);
    expect(conversation.fake.request.open(), 'the open request').toBeNull();
    expect(conversation.fake.request.latest()?.status, 'the request').toBe('WITHDRAWN');
  });
});
