import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  aboutItem,
  armReadback,
  callsOf,
  cardsSent,
  dialIn,
  drain,
  endConversationsAfterEach,
  expectOneCard,
  press,
  say,
  spokenAfter,
  startSolo,
  type Conversation,
} from './conversation-call.js';

/*
 * One open request per basket in a whole call (docs/FEATURES.md, F05: its behaviour and acceptance
 * criterion 17; docs/TRD.md, section 10; docs/EDGE_CASES.md, EC-INT-21): while a request is open,
 * words that would start a new change get the line that a request is already open, with 6 for its
 * status, at once. No question about the new change comes first, no draft is made and no second
 * card is sent. With the offer to withdraw the open request waiting, heard to the end, the line is
 * followed in the same text by that offer and its keys, and the words withdraw nothing.
 *
 * Each call is a solo demo on the sample basket, where the open request is a removal of the bread.
 */

endConversationsAfterEach();

/** The line, word for word. */
const REQUEST_OPEN = 'A request is already open. Press 6 for its status.';

/** Said after the line, in the same text, while the offer to withdraw the bread request is armed. */
const BREAD_OFFER_WAITING =
  'The offer to withdraw your request for bread is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';

/**
 * A solo call in which the removal of the bread was read back and sent by a fresh 1. With
 * `filterCoffee`, filter coffee was scanned first, so both coffees are on the bill.
 */
async function breadRequestOpen(options: {
  readonly filterCoffee: boolean;
}): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  if (options.filterCoffee) {
    conversation.fake.register.scan('COF-F');
    await drain(conversation);
  }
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

describe('[F05] a new change while a request is open, in a whole call', () => {
  it('[F05] with the bread request open and both coffees on the bill, "remove coffee" gets only the open-request line: no question, no draft and no second card', async () => {
    const conversation = await breadRequestOpen({ filterCoffee: true });
    conversation.model.answer(
      'remove coffee',
      aboutItem(COFFEE, (ref) => ({ kind: 'removeDraft', ref })),
    );
    const drafts = callsOf(conversation.fake, 'draft.create').length;

    const heard = await spokenAfter(conversation, () => say(conversation, 'remove coffee'));
    expect(heard, 'what the caller hears for the words').toEqual([REQUEST_OPEN]);
    expect(callsOf(conversation.fake, 'draft.create'), 'no draft is made').toHaveLength(drafts);
    expect(cardsSent(conversation.fake), 'no second card').toHaveLength(1);
    expect(conversation.fake.request.open()?.status, 'the bread request is as it was').toBe(
      'QUEUED',
    );
  });

  it('[F05] with the offer to withdraw the bread request heard to the end, "take some of the coffee off" gets only the open-request line, followed in the same text by the offer still waiting with its keys, and nothing is withdrawn', async () => {
    const conversation = await breadRequestOpen({ filterCoffee: false });
    await press(conversation, '6');
    // The offer names the bread and ends with the instruction to press 1: heard to the end.
    const offer = await armReadback(conversation, 'bread');
    expect(offer.text, 'what was heard to the end is the offer to withdraw').toMatch(
      /\bwithdraw\b/i,
    );
    conversation.model.answer(
      'take some of the coffee off',
      aboutItem(COFFEE, (ref) => ({ kind: 'relativeQuantityDraft', ref, delta: -1 })),
    );
    const drafts = callsOf(conversation.fake, 'draft.create').length;

    const heard = await spokenAfter(conversation, () =>
      say(conversation, 'take some of the coffee off'),
    );
    expect(heard, 'what the caller hears for the words').toEqual([
      `${REQUEST_OPEN} ${BREAD_OFFER_WAITING}`,
    ]);
    expect(callsOf(conversation.fake, 'request.withdraw'), 'nothing is withdrawn').toEqual([]);
    expect(callsOf(conversation.fake, 'draft.create'), 'no draft is made').toHaveLength(drafts);
    expect(cardsSent(conversation.fake), 'no second card').toHaveLength(1);
    expect(conversation.fake.request.open()?.status, 'the bread request is still open').toBe(
      'QUEUED',
    );
  });
});
