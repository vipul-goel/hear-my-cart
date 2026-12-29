import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { REPLAY_HOLD_LIMIT_MS } from '@hear-my-cart/server/voice/session';
import { describe, expect, it } from 'vitest';

import { waitToSpeakMs } from '../../../support/mock-relay-caller/index.js';
import {
  COFFEE,
  MAKE_COFFEE_ONE,
  aboutItem,
  armReadback,
  bargeIn,
  callsOf,
  cardsSent,
  coffeeReadback,
  currentDraftId,
  discardReasons,
  draftsMade,
  drain,
  endConversationsAfterEach,
  endReasons,
  expectCoffeeCard,
  expectItemOffered,
  expectKeysNamed,
  expectNoCard,
  expectOneCard,
  expectReadback,
  latestReadback,
  lineOf,
  modelWasAsked,
  press,
  readbacksOf,
  replyWith,
  saysAmount,
  say,
  sayOver,
  speakUp,
  spokenAfter,
  wait,
  type Conversation,
} from './conversation-call.js';

/*
 * The consent gate in a whole call (docs/FEATURES.md, F05 and section 6.5; docs/TRD.md, section
 * 9.4; docs/TEST_PLAN.md, T06; docs/EDGE_CASES.md, EC-CONS): a card is sent only by a fresh 1, a
 * 1 pressed after the readback has played to the end and the guard window has passed, or by a clear
 * yes whose beginning was reported after that and whose words came late enough. An early, buffered or
 * held 1 sends nothing, and neither does a yes with no such report; no other words confirm, withdraw
 * or approve; an interrupted readback is read again with the draft kept; a draft expires after 45
 * seconds; 2 and a clear no cancel; and one consent sends one card.
 *
 * "No card" means the fake request facade accepted no submit. Each call asks to make the coffee
 * one on the sample basket, where the coffee is at two.
 */

endConversationsAfterEach();

/** How long after an interruption with no final prompt the readback is read again. */
function holdMs(conversation: Conversation): number {
  return Math.max(REPLAY_HOLD_LIMIT_MS, conversation.timing.alertQuietMs);
}

/** Fails unless the coffee draft is still the current one, never discarded. */
function expectDraftKept(
  conversation: Conversation,
  draftId: ReturnType<typeof currentDraftId>,
): void {
  expect(currentDraftId(conversation.fake), 'the draft stays').toBe(draftId);
  expect(discardReasons(conversation.fake, draftId), 'the draft was never discarded').toEqual([]);
}

describe('[T06] the consent gate in a whole call', () => {
  it.each(['yes', 'yes send it'])(
    '[T06] a spoken "%s" that certainly began after the finished readback and its guard window sends exactly one card and never reaches the model; the same words again, and a 1, send nothing more (EC-CONS-14)',
    async (yes) => {
      const conversation = await coffeeReadback();
      await armReadback(conversation, COFFEE);
      await wait(conversation, waitToSpeakMs(yes));
      expectNoCard(conversation, 'the caller has not answered yet');
      await speakUp(conversation, yes);
      const request = expectCoffeeCard(conversation);

      await speakUp(conversation, yes);
      await press(conversation, '1');
      await drain(conversation);
      expect(cardsSent(conversation.fake), 'still one card').toEqual([request]);
      expect(modelWasAsked(conversation, yes), 'a yes is no matter for the model').toBe(false);
    },
  );

  it.each([
    { yes: 'yes', partials: ['ye'] },
    { yes: 'yes send it', partials: [] },
  ])(
    '[T06] a spoken "$yes" just as the guard window ends, which may have begun over the readback, sends nothing: the question is read again with the draft kept, and only a fresh 1 after that sends one card (EC-CONS-03)',
    async ({ yes, partials }) => {
      const conversation = await coffeeReadback();
      const draftId = currentDraftId(conversation.fake);
      await armReadback(conversation, COFFEE);
      const readBefore = readbacksOf(conversation, COFFEE).length;

      await say(conversation, yes, { partials });
      expectNoCard(conversation, 'a yes that is not certainly an answer sends nothing');
      expect(readbacksOf(conversation, COFFEE), 'the question is read again').toHaveLength(
        readBefore + 1,
      );
      expect(modelWasAsked(conversation, yes), 'a yes is no matter for the model').toBe(false);
      await press(conversation, '1');
      await drain(conversation);
      expectNoCard(conversation, 'a 1 during the new readback sends nothing');
      expectDraftKept(conversation, draftId);

      await armReadback(conversation, COFFEE);
      expectNoCard(conversation, 'the yes does not count later');
      await press(conversation, '1');
      expectCoffeeCard(conversation);
    },
  );

  it.each(['no', 'cancel it'])(
    '[T06] a spoken "%s" after the readback cancels the draft, and a yes and a 1 after it send nothing (EC-CONS-10)',
    async (no) => {
      const conversation = await coffeeReadback();
      const draftId = currentDraftId(conversation.fake);
      await armReadback(conversation, COFFEE);
      await say(conversation, no);
      expect(discardReasons(conversation.fake, draftId)).toEqual(['cancelled']);
      expect(conversation.fake.draft.current(), 'no draft is left').toBeNull();
      expect(endReasons(conversation)).toEqual(['cancelled']);

      conversation.model.answer('yes', replyWith({ kind: 'unsupported' }));
      await speakUp(conversation, 'yes');
      await press(conversation, '1');
      await drain(conversation);
      expectNoCard(conversation, 'a yes and a 1 after the cancellation send nothing');
    },
  );

  it('[T06] a 1 pressed while the readback plays sends nothing and does not count later; a fresh 1 after it sends one card (EC-CONS-01)', async () => {
    const conversation = await coffeeReadback();
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 during the readback sends nothing');

    await armReadback(conversation, COFFEE);
    await drain(conversation);
    expectNoCard(conversation, 'the early 1 does not count once the readback has finished');

    // The line about the early 1 was said last, so a silence may have brought the question again.
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  it('[T06] a 1 inside the guard window after the readback finished sends nothing; a 1 once it has passed sends one card (EC-CONS-02)', async () => {
    const conversation = await coffeeReadback();
    const { consentGuardMs } = conversation.timing;
    expect(consentGuardMs, 'the documented default').toBe(300);
    conversation.tracker.finish(latestReadback(conversation, COFFEE).id);

    await wait(conversation, consentGuardMs - 1);
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 inside the guard window sends nothing');
    await wait(conversation, 1);
    expectNoCard(conversation, 'and does not count once the window has passed');

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  it('[T06] digits pressed during the readback and delivered as it finishes send nothing and act as no hotkey; a fresh 1 then sends one card (EC-CONS-05, EC-CONS-12)', async () => {
    const conversation = await coffeeReadback();
    conversation.tracker.finish(latestReadback(conversation, COFFEE).id);
    const buffered = await spokenAfter(conversation, () => press(conversation, '131'));
    expectNoCard(conversation, 'buffered digits send nothing');
    expect(
      buffered.some((utterance) => saysAmount(utterance, 114_000)),
      'a buffered 3 does not give the total',
    ).toBe(false);

    await armReadback(conversation, COFFEE);
    const armed = await spokenAfter(conversation, () => press(conversation, '35'));
    expectNoCard(conversation, 'digits other than 1, 2 and 7 send nothing');
    expect(
      armed.some((utterance) => saysAmount(utterance, 114_000)),
      'while the confirmation is pending, 3 is not the total key',
    ).toBe(false);

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  const SPEECH_OVER_THE_READBACK = [
    { speech: 'did you get the milk', what: 'background speech', intent: 'unsupported' },
    { speech: 'what is the total', what: 'a question', intent: 'total' },
  ] as const;

  it.each(SPEECH_OVER_THE_READBACK)(
    '[T06] $what over the readback sends nothing: the readback is read again with the draft kept, a 1 before it has been read in full sends nothing, and a fresh 1 after it sends one card (EC-CONS-09, EC-PAUSE-11)',
    async ({ speech, intent }) => {
      const conversation = await coffeeReadback();
      const draftId = currentDraftId(conversation.fake);
      conversation.model.answer(
        speech,
        replyWith(intent === 'total' ? { kind: 'query', field: 'total' } : { kind: 'unsupported' }),
      );
      const readBefore = readbacksOf(conversation, COFFEE).length;

      await wait(conversation, 100);
      await sayOver(conversation, speech);
      await press(conversation, '1');
      expectNoCard(conversation, 'a 1 after the interruption sends nothing');

      await wait(conversation, holdMs(conversation));
      expect(readbacksOf(conversation, COFFEE), 'the readback is read again').toHaveLength(
        readBefore + 1,
      );
      expectDraftKept(conversation, draftId);
      await press(conversation, '1');
      expectNoCard(conversation, 'a 1 while the readback is read again sends nothing');

      await armReadback(conversation, COFFEE);
      await press(conversation, '1');
      expectCoffeeCard(conversation);
    },
  );

  it('[T06] speech over the readback that is a new request replaces the draft, the new request is read back, and only a fresh 1 after it sends (EC-CONS-08)', async () => {
    const conversation = await coffeeReadback();
    conversation.model.answer(
      'actually remove them',
      aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref })),
    );

    await wait(conversation, 100);
    await sayOver(conversation, 'actually remove them');
    const drafts = draftsMade(conversation.fake);
    expect(
      drafts.map((made) => made.draft.kind),
      'the new request replaces the draft',
    ).toEqual(['setQuantity', 'remove']);
    expect(currentDraftId(conversation.fake)).toBe(drafts[1]?.draft.draftId);
    expectReadback(latestReadback(conversation, COFFEE).text, { item: COFFEE });
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 during the new readback sends nothing');

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectOneCard(conversation, { sku: 'COF-I', kind: 'remove', proposedQuantity: 0 });
  });

  it('[T06] a 1 pressed after speech, before the call has worked out the words, sends nothing: the caller is told so and hears the readback again, a 1 before that was heard sends nothing, and a fresh 1 after it sends one card (EC-CONS-25)', async () => {
    const conversation = await coffeeReadback();
    await armReadback(conversation, COFFEE);
    conversation.model.answer(
      'wait the filter one',
      replyWith({ kind: 'unsupported' }, { delayMs: 1000 }),
    );

    await say(conversation, 'wait, the filter one');
    expect(
      modelWasAsked(conversation, 'wait, the filter one'),
      'the words are with the model',
    ).toBe(true);
    const told = await spokenAfter(conversation, () => press(conversation, '1'));
    expectNoCard(conversation, 'a 1 before the call worked out the words sends nothing');
    expect(told, 'the caller is told that nothing was sent, and is asked again').toEqual([
      'Nothing was sent yet. Let me ask again.',
      latestReadback(conversation, COFFEE).text,
    ]);
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 before the new readback was heard sends nothing');

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  it('[T06] a draft left 45 seconds after its readback expires, and a later 1 sends nothing; asked again, a fresh readback and a fresh 1 send one card (EC-CONS-13)', async () => {
    const conversation = await coffeeReadback();
    expect(DRAFT_EXPIRY_MS, 'the documented draft lifetime').toBe(45_000);
    const [made] = draftsMade(conversation.fake);
    if (made === undefined) throw new Error('No draft was made.');
    await armReadback(conversation, COFFEE);

    await wait(conversation, made.draft.expiresAt - conversation.app.scheduler.now());
    await press(conversation, '1');
    await drain(conversation);
    expectNoCard(conversation, 'a 1 after the draft expired sends nothing');

    await say(conversation, MAKE_COFFEE_ONE);
    expect(draftsMade(conversation.fake), 'a fresh draft is made').toHaveLength(2);
    expectReadback(latestReadback(conversation, COFFEE).text, {
      item: COFFEE,
      counts: ['two', 'one'],
    });
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expectCoffeeCard(conversation);
  });

  it.each([
    { when: 'while the readback plays', armed: false },
    { when: 'after the readback finished', armed: true },
  ])(
    '[T06] 2 $when cancels the draft, and a later 1 sends nothing (EC-CONS-10)',
    async ({ armed }) => {
      const conversation = await coffeeReadback();
      const draftId = currentDraftId(conversation.fake);
      if (armed) await armReadback(conversation, COFFEE);

      await press(conversation, '2');
      expect(discardReasons(conversation.fake, draftId), 'the draft is cancelled').toEqual([
        'cancelled',
      ]);
      expect(conversation.fake.draft.current(), 'no draft is left').toBeNull();
      expect(endReasons(conversation)).toEqual(['cancelled']);

      await drain(conversation);
      await press(conversation, '1');
      await drain(conversation);
      expectNoCard(conversation, 'a 1 after the cancellation sends nothing');
    },
  );

  it('[T06] a fresh 1 sends exactly one card, and a second 1 neither sends a second card nor withdraws the first (EC-CONS-14)', async () => {
    const conversation = await coffeeReadback();
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    const request = expectCoffeeCard(conversation);

    await press(conversation, '1');
    await drain(conversation);
    await press(conversation, '1');
    await drain(conversation);
    expect(cardsSent(conversation.fake), 'still one card').toEqual([request]);
    expect(callsOf(conversation.fake, 'request.withdraw'), 'nothing is withdrawn').toEqual([]);
    expect(conversation.fake.requests.sent().map((sent) => sent.status)).toEqual(['QUEUED']);
  });

  it('[T06] spoken words that are no clear yes or no, approve, apply and close phrases among them, send nothing and keep the draft while the readback waits, and spoken withdraw, approve and cancel phrases change nothing once the card is sent', async () => {
    const conversation = await coffeeReadback();
    const draftId = currentDraftId(conversation.fake);
    const pending = ['send the request', 'yes approve it', 'apply it', 'close it'];
    const open = ['withdraw my request', 'approve the change', 'cancel the request'];
    for (const text of [...pending, ...open]) {
      conversation.model.answer(text, replyWith({ kind: 'unsupported' }));
    }

    await armReadback(conversation, COFFEE);
    for (const text of pending) {
      await say(conversation, text);
      await drain(conversation);
    }
    expectNoCard(conversation, 'no spoken phrase sends');
    expectDraftKept(conversation, draftId);

    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    const request = expectCoffeeCard(conversation);
    for (const text of open) {
      await say(conversation, text);
      await drain(conversation);
    }
    expect(callsOf(conversation.fake, 'request.withdraw'), 'nothing is withdrawn').toEqual([]);
    expect(conversation.fake.requests.sent(), 'the request is as it was sent').toEqual([request]);
  });

  it('[T06] after three interrupted readbacks of one draft the call stops reading it, says nothing was sent and offers 7, 2 or the keypad menu; the hash key then opens the menu and ends the draft as cancelled, with nothing sent (EC-CONS-23, EC-PAUSE-11)', async () => {
    const conversation = await coffeeReadback();
    const draftId = currentDraftId(conversation.fake);
    const stopped =
      'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.';

    for (let interruption = 1; interruption <= 3; interruption += 1) {
      const readback = latestReadback(conversation, COFFEE);
      expect(
        conversation.tracker.answer(readback.id),
        `readback ${String(interruption)} is playing`,
      ).toBe('not-finished');
      await wait(conversation, 100);
      bargeIn(conversation);
      await wait(conversation, holdMs(conversation));
      const expected = interruption < 3 ? interruption + 1 : 3;
      expect(
        readbacksOf(conversation, COFFEE),
        `readbacks after interruption ${String(interruption)}`,
      ).toHaveLength(expected);
    }

    expect(conversation.call.heard(stopped), 'the call says it stopped, once').toBe(1);
    expect(stopped, 'nothing was sent').toMatch(
      /\bnothing\b[^.?!]*\bsent\b|\bnot\b[^.?!]*\bsent\b/i,
    );
    expectKeysNamed(stopped, ['7', '2'], 'the stop message');
    expect(stopped, 'the stop message offers the keypad menu').toMatch(/\b(?:keypad|menu)\b/i);
    expectDraftKept(conversation, draftId);

    await press(conversation, '1');
    await drain(conversation);
    expectNoCard(conversation, 'a 1 once the readbacks stopped sends nothing');

    expectItemOffered(await spokenAfter(conversation, () => press(conversation, '#')));
    expect(discardReasons(conversation.fake, draftId), 'the draft ends as cancelled').toEqual([
      'cancelled',
    ]);
    expect(conversation.fake.draft.current(), 'no draft is left').toBeNull();
    expect(endReasons(conversation)).toEqual(['cancelled']);
    expectNoCard(conversation, 'nothing is sent');
    expect(lineOf(conversation.fake, 'COF-I').quantity, 'the bill is unchanged').toBe(2);
  });
});
