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
  type Conversation,
} from './conversation-call.js';

/*
 * The reminder after a refusal, in whole calls (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05). A
 * request waits for its key, heard to the end: a draft's readback, or the offer to withdraw the open
 * request. The caller says something the call refuses, and the refusal leaves the waiting request
 * as it was. In the same text, right after the refusal, the call says that the request is still
 * waiting and which keys act on it. Nothing is sent or withdrawn until a fresh 1, and one fresh 1
 * then sends exactly one request, or withdraws the open request once.
 *
 * Each call is a solo demo on the sample basket. The words of a refusal are checked without
 * stopping the test, so that the rest of the call is checked too.
 */

endConversationsAfterEach();

const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const REQUEST_OPEN = 'A request is already open. Press 6 for its status.';
const COFFEE_WAITING =
  'Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.';
const BREAD_OFFER_WAITING =
  'The offer to withdraw your request for bread is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';

const TAKE_THREE_OFF = 'take three coffees off';
const REMOVE_TEA = 'remove the tea';

/** A solo call in which the removal of the bread was read back and sent by a fresh 1. */
async function breadRequestOpen(): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  conversation.model.answer(
    'remove the bread',
    aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref })),
  );
  await say(conversation, 'remove the bread');
  await armReadback(conversation, 'bread');
  await press(conversation, '1');
  expectOneCard(conversation, { sku: 'BRD', kind: 'remove', proposedQuantity: 0 });
  await drain(conversation);
  return conversation;
}

describe('[T06] after a refusal, the call names the request still waiting, in a whole call', () => {
  it('[T06] the coffee readback heard to the end, then a quantity out of range: the refusal and, in the same text, that the coffee request is still waiting; no card until a fresh 1, which sends exactly the coffee card', async () => {
    const conversation = await coffeeReadback();
    await armReadback(conversation, COFFEE);
    conversation.model.answer(
      TAKE_THREE_OFF,
      aboutItem(COFFEE, (ref) => ({ kind: 'relativeQuantityDraft', ref, delta: -3 })),
    );

    const heard = await spokenAfter(conversation, () => say(conversation, TAKE_THREE_OFF));
    expect
      .soft(heard, 'what the caller hears for the words')
      .toEqual([`${OUT_OF_RANGE} ${COFFEE_WAITING}`]);
    expectNoCard(conversation, 'the refused words send nothing');

    await press(conversation, '1');
    await drain(conversation);
    expectCoffeeCard(conversation);
  });

  it('[T06] the offer to withdraw the bread request heard to the end, then a new change: the open-request line and, in the same text, that the offer is still waiting; nothing is withdrawn until a fresh 1, which withdraws the request once', async () => {
    const conversation = await breadRequestOpen();
    await press(conversation, '6');
    const offer = await armReadback(conversation, 'bread');
    expect(offer.text, 'what was heard to the end is the offer to withdraw').toMatch(
      /\bwithdraw\b/i,
    );
    conversation.model.answer(
      REMOVE_TEA,
      aboutItem('tea', (ref) => ({ kind: 'removeDraft', ref })),
    );

    const heard = await spokenAfter(conversation, () => say(conversation, REMOVE_TEA));
    expect
      .soft(heard, 'what the caller hears for the words')
      .toEqual([`${REQUEST_OPEN} ${BREAD_OFFER_WAITING}`]);
    expect(callsOf(conversation.fake, 'request.withdraw'), 'withdrawals by the words').toEqual([]);
    expect(conversation.fake.request.open()?.status, 'the bread request is still open').toBe(
      'QUEUED',
    );

    await press(conversation, '1');
    await drain(conversation);
    expect(
      callsOf(conversation.fake, 'request.withdraw').map((call) => call.result.ok),
      'withdrawals',
    ).toEqual([true]);
    expect(conversation.fake.request.open(), 'the open request').toBeNull();
    expect(conversation.fake.request.latest()?.status, 'the bread request').toBe('WITHDRAWN');
  });
});
