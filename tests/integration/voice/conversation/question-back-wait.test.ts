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
 * The wait after a question back, and the new reading after the recovery prompt, in a whole call
 * (docs/TRD.md, section 9.4; docs/EDGE_CASES.md, EC-CONS-25; docs/TEST_PLAN.md, T06): once a
 * readback or a withdraw offer has played to the end, words the call answers with a question back
 * are not worked out yet. A 1 pressed then sends or withdraws nothing: the caller hears so, and the
 * question is read again. A 1 over that reading does nothing either, and the first 1 after it sends or
 * withdraws once. After the recovery prompt the request is read again, and only a 1 after that reading
 * counts.
 *
 * Each call is a solo demo on the sample basket: instant coffee 2, rice 1, bread 1 and tea 1.
 */

endConversationsAfterEach();

/** The line for a 1 the call did not count, before the request, or the offer, is read again. */
const DRAFT_NOT_COUNTED = 'Nothing was sent yet. Let me ask again.';
const OFFER_NOT_COUNTED = 'Your request was not withdrawn yet. Let me ask again.';

const HOW_MANY = 'How many should remain?';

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

describe('[T06] after a question back a 1 waits, and after the recovery prompt the request is read again, in a whole call', () => {
  it('[T06] the removal of the tea heard to the end; "take some of the coffee off" gets "How many should remain?"; a 1 sends no card and the request for tea is read again; a 1 over that reading sends none, then or later, and the first 1 after it sends one card, the tea removal', async () => {
    const conversation = await dialIn();
    await startSolo(conversation);
    conversation.model.answer(
      'remove the tea',
      aboutItem('tea', (ref) => ({ kind: 'removeDraft', ref })),
    );
    await say(conversation, 'remove the tea');
    const readback = await armReadback(conversation, 'tea');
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
    expect(told, 'what the caller hears for the first 1').toEqual([
      DRAFT_NOT_COUNTED,
      readback.text,
    ]);
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 over the new reading sends no card');

    await armReadback(conversation, 'tea');
    expectNoCard(conversation, 'neither 1 counts later');
    await press(conversation, '1');
    expectOneCard(conversation, { sku: 'TEA', kind: 'remove', proposedQuantity: 0 });
  });

  it(`[T06] instant coffee from two to one heard to the end; "actually, make it three" and the model times out: the caller hears "Sorry, I didn't catch that." and the request again; a 1 while it is read sends no card, then or later; a fresh 1 after it sends one card, coffee two to one`, async () => {
    const conversation = await coffeeReadback();
    const readback = await armReadback(conversation, COFFEE);
    conversation.model.answer('actually, make it three', timesOut(conversation.timing));

    const heard = await spokenAfter(conversation, () =>
      say(conversation, 'actually, make it three'),
    );
    expect(heard, 'the line for the words, which names no key, and the request again').toEqual([
      "Sorry, I didn't catch that.",
      readback.text,
    ]);

    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 over the new reading sends no card');
    await armReadback(conversation, COFFEE);
    expectNoCard(conversation, 'that 1 does not count later');
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  it('[T06] the offer to withdraw the bread request heard to the end; "how much is the coffee" with both coffees on the bill gets the question which coffee; a 1 withdraws nothing and the offer to withdraw the request for bread is read again; a 1 over that reading withdraws nothing, then or later, and the first 1 after it withdraws the request once', async () => {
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
    expect(told, 'what the caller hears for the first 1').toEqual([
      OFFER_NOT_COUNTED,
      'Do you want to withdraw your request for bread? Please say yes to withdraw it, or no to keep it.',
    ]);
    await press(conversation, '1');
    expect(withdrawals(conversation), 'withdrawn by a 1 over the new reading').toEqual([]);

    await armReadback(conversation, 'bread');
    expect(withdrawals(conversation), 'neither 1 counts later').toEqual([]);
    await press(conversation, '1');
    expect(withdrawals(conversation), 'withdrawals').toHaveLength(1);
    expect(conversation.fake.request.open(), 'the open request').toBeNull();
    expect(conversation.fake.request.latest()?.status, 'the request').toBe('WITHDRAWN');
  });
});
