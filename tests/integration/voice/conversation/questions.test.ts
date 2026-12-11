import { describe, expect, it } from 'vitest';

import {
  CLARIFYING,
  COFFEE,
  DIAGNOSIS,
  TWO_PACKETS_ON_THE_REGISTER,
  aboutItem,
  dialIn,
  drain,
  draftsMade,
  endConversationsAfterEach,
  expectEveryDraftReadBack,
  expectNoCard,
  expectReadback,
  finishSpeech,
  inWords,
  latestReadback,
  modelWasAsked,
  normalised,
  outsideRef,
  readbacksOf,
  refsNaming,
  replyWith,
  say,
  spokenAfter,
  startSolo,
  type Conversation,
  type ModelReply,
} from './conversation-call.js';

/*
 * Questions and ambiguity in a whole call (docs/FEATURES.md, F02 and F04; docs/TEST_PLAN.md, T04;
 * docs/EDGE_CASES.md, EC-INT): unit price and line price are separate answers, a question never
 * creates a request, an ambiguous or missing item gets a clarifying question and never an action,
 * and every draft is read back. The model's replies are scripted as an honest model would answer,
 * and also with the worst case, to show that the call holds whatever the model proposes.
 */

endConversationsAfterEach();

/** A solo call on the sample basket. */
async function soloCall(): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  return conversation;
}

/** The last thing the call sent the model; fails the test when it sent nothing. */
function lastContext(conversation: Conversation): Conversation['model']['contexts'][number] {
  const context = conversation.model.contexts.at(-1);
  if (context === undefined) throw new Error('The call asked the model nothing.');
  return context;
}

/** Fails if anything was drafted, read back or sent. */
function expectNothingDrafted(conversation: Conversation): void {
  expect(draftsMade(conversation.fake), 'no draft').toEqual([]);
  expect(readbacksOf(conversation, 'coffee'), 'nothing is read back').toEqual([]);
  expectNoCard(conversation);
}

describe('[T04] questions and ambiguity in a whole call', () => {
  it('[T04] the unit price and the line price of instant coffee are two distinct answers (F02)', async () => {
    const conversation = await soloCall();
    conversation.model.answer(
      'what does one packet of instant coffee cost',
      aboutItem(COFFEE, (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    conversation.model.answer(
      'what do the instant coffees cost together',
      aboutItem(COFFEE, (ref) => ({ kind: 'query', field: 'linePrice', ref })),
    );

    const unit = (
      await spokenAfter(conversation, () =>
        say(conversation, 'what does one packet of instant coffee cost'),
      )
    ).join(' ');
    const line = (
      await spokenAfter(conversation, () =>
        say(conversation, 'what do the instant coffees cost together'),
      )
    ).join(' ');

    expect(unit, 'the unit price and the line price are two different answers').not.toBe(line);
    expect(normalised(unit), 'the unit price states the price of one packet').toContain(
      normalised(inWords(24_000)),
    );
    expect(normalised(unit), 'the unit price does not state the price of two').not.toContain(
      normalised(inWords(48_000)),
    );
    expect(
      normalised(unit)
        .split(normalised(inWords(24_000)))
        .join(' '),
      'the unit price says that it is for one packet',
    ).toMatch(/\b(?:one|packet|each|per)\b/);
    expect(normalised(line), 'the line price states the price of two packets').toContain(
      normalised(inWords(48_000)),
    );
    expect(
      normalised(line)
        .split(normalised(inWords(48_000)))
        .join(' '),
      'the line price says that it is for two',
    ).toMatch(/\b(?:two|2)\b/);
    expectNothingDrafted(conversation);
  });

  it('[T04] with filter coffee scanned, "remove coffee" gets a clarifying question and no draft, and "the instant one" then gives a removal readback for instant coffee (EC-INT-01, EC-INT-02)', async () => {
    const conversation = await soloCall();
    conversation.fake.register.scan('COF-F');
    await drain(conversation);
    conversation.model.answer(
      'remove coffee',
      aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref })),
    );
    conversation.model.answer(
      'the instant one',
      aboutItem(COFFEE, (ref) => ({ kind: 'removeDraft', ref })),
    );

    const asked = await spokenAfter(conversation, () => say(conversation, 'remove coffee'));
    expect(
      refsNaming(lastContext(conversation), 'coffee'),
      'both coffees on the bill are candidates',
    ).toHaveLength(2);
    expect(asked.join(' '), 'the caller is asked which coffee').toMatch(CLARIFYING);
    expectNothingDrafted(conversation);

    await say(conversation, 'the instant one');
    expect(
      draftsMade(conversation.fake).map((made) => [made.line.item.spokenName, made.draft.kind]),
      'the clarification resolves to instant coffee',
    ).toEqual([[COFFEE, 'remove']]);
    expectReadback(latestReadback(conversation, COFFEE).text, { item: COFFEE });
    expectNoCard(conversation, 'no card without a fresh 1');
  });

  it('[T04] "why two?" about the coffee is answered with what the register shows, diagnoses nothing and drafts nothing (EC-INT-04)', async () => {
    const conversation = await soloCall();
    const quantity = aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref }));
    conversation.model.answer('How many coffees?', quantity);
    conversation.model.answer('Why two?', quantity);

    await spokenAfter(conversation, () => say(conversation, 'How many coffees?'));
    const answer = (await spokenAfter(conversation, () => say(conversation, 'Why two?'))).join(' ');
    expect(answer, 'the register quantity, as a fact').toMatch(TWO_PACKETS_ON_THE_REGISTER);
    expect(answer, 'no mistake is diagnosed').not.toMatch(DIAGNOSIS);
    expectNothingDrafted(conversation);
  });

  it('[T04] "why two?" drafts nothing even when the model proposes removing the coffee: a question never creates a request', async () => {
    const conversation = await soloCall();
    conversation.model.answer(
      'How many coffees?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    conversation.model.answer(
      'Why two?',
      aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref })),
    );

    await spokenAfter(conversation, () => say(conversation, 'How many coffees?'));
    await spokenAfter(conversation, () => say(conversation, 'Why two?'));
    expect(modelWasAsked(conversation, 'Why two?'), 'the model was asked, and proposed it').toBe(
      true,
    );
    expectNothingDrafted(conversation);
  });

  const REMOVE_IT_REPLIES: readonly (readonly [string, ModelReply])[] = [
    ['a clarification', replyWith({ kind: 'clarify' })],
    [
      'a removal naming a reference that was never sent',
      (context) => ({ kind: 'intent', intent: { kind: 'removeDraft', ref: outsideRef(context) } }),
    ],
  ];

  it.each(REMOVE_IT_REPLIES)(
    '[T04] "remove it" with no item in context drafts nothing, and no candidate is made up (model reply: %s) (EC-INT-03, EC-MODEL-05)',
    async (label, reply) => {
      const conversation = await soloCall();
      conversation.model.answer('remove it', reply);
      const spoken = await spokenAfter(conversation, () => say(conversation, 'remove it'));
      expect(modelWasAsked(conversation, 'remove it'), 'the model was asked').toBe(true);
      expect(spoken.join(' ').trim(), 'the caller is answered').not.toBe('');
      if (label === 'a clarification') {
        expect(spoken.join(' '), 'the caller is asked which item').toMatch(CLARIFYING);
      }
      expectNothingDrafted(conversation);
    },
  );

  it('[T04] no draft is made silently: each draft of a call is read back before anything can be sent (F04, F05)', async () => {
    const conversation = await soloCall();
    conversation.model.answer(
      'take the bread off',
      aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref })),
    );
    conversation.model.answer(
      'can they check the rice price',
      aboutItem('rice', (ref) => ({ kind: 'reviewDraft', ref, subject: 'price' })),
    );

    await say(conversation, 'take the bread off');
    expectReadback(latestReadback(conversation, 'bread').text, { item: 'bread' });
    // The caller hears the readback out, then asks for something else instead.
    finishSpeech(conversation);
    await say(conversation, 'can they check the rice price');
    const review = latestReadback(conversation, 'rice').text;
    expectReadback(review, { item: 'rice' });
    expect(review, 'the readback names the review type').toMatch(/\bprice\b/i);

    expect(draftsMade(conversation.fake).map((made) => made.draft.kind)).toEqual([
      'remove',
      'priceReview',
    ]);
    expectEveryDraftReadBack(conversation);
    expectNoCard(conversation, 'no card without a fresh 1');
  });
});
