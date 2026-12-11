import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  aboutItem,
  armReadback,
  dialIn,
  draftsMade,
  endConversationsAfterEach,
  expectCoffeeCard,
  expectNoCard,
  expectReadback,
  latestReadback,
  press,
  refsNaming,
  say,
  spokenAfter,
  startSolo,
  wholeWords,
} from './conversation-call.js';

/*
 * One whole call as a shopper makes it (docs/FEATURES.md, journey 3.2 and F02 to F05;
 * docs/EDGE_CASES.md, EC-INT-05 and EC-CONS-21): 1 at the welcome starts the solo demo, "How
 * many coffees?" is answered with the quantity on the register, "Ask them to make it one." is read
 * back with the current and the proposed quantity, and a fresh 1 after the readback sends one card.
 */

endConversationsAfterEach();

const HOW_MANY = 'How many coffees?';
const MAKE_IT_ONE = 'Ask them to make it one.';

describe('[T04] [T06] a whole conversation', () => {
  it('[T04] [T06] "How many coffees?" gets the register quantity, "Ask them to make it one." is read back with two and one, and a fresh 1 sends one card (EC-INT-05, EC-CONS-21)', async () => {
    const conversation = await dialIn();
    await startSolo(conversation);
    conversation.model.answer(
      HOW_MANY,
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    conversation.model.answer(
      MAKE_IT_ONE,
      aboutItem('coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
    );

    const answer = (await spokenAfter(conversation, () => say(conversation, HOW_MANY))).join(' ');
    expect(answer, 'the quantity on the register').toMatch(wholeWords('two'));
    const [question] = conversation.model.contexts;
    if (question === undefined) throw new Error('The question never reached the model.');
    expect(refsNaming(question, COFFEE), 'instant coffee is a candidate').toHaveLength(1);
    expect(
      refsNaming(question, 'filter coffee'),
      'filter coffee, in the catalog only, is not offered',
    ).toEqual([]);
    expect(draftsMade(conversation.fake), 'a question drafts nothing').toEqual([]);

    await say(conversation, MAKE_IT_ONE);
    expectReadback(latestReadback(conversation, COFFEE).text, {
      item: COFFEE,
      counts: ['two', 'one'],
    });
    expectNoCard(conversation, 'nothing is sent before the fresh 1');

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });
});
