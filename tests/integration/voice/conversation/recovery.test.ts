import { describe, expect, it } from 'vitest';

import {
  BASKET_ITEMS,
  COFFEE,
  PAUSE_CONFIG,
  RESUME_CONFIG,
  aboutItem,
  armReadback,
  cashierApplies,
  configs,
  dialIn,
  drain,
  draftsMade,
  endConversationsAfterEach,
  expectCoffeeCard,
  expectItemOffered,
  expectKeysNamed,
  expectNoCard,
  expectPauseMessage,
  expectReadback,
  expectRecoveryPrompt,
  finishSpeech,
  latestReadback,
  modelWasAsked,
  outsideRef,
  press,
  readbacksOf,
  refsNaming,
  replyRaw,
  replyWith,
  say,
  sayOver,
  saysAmount,
  spokenAfter,
  startSolo,
  timesOut,
  wait,
  wholeWords,
  type Conversation,
  type ModelReply,
  type Timing,
} from './conversation-call.js';

/*
 * Recovery without the language model in a whole call (docs/FEATURES.md, F03, F08 and sections
 * 6.4 and 6.7; docs/TRD.md, sections 9.1 and 11.3; docs/TEST_PLAN.md, T12; docs/EDGE_CASES.md,
 * EC-PAUSE, EC-MODEL and EC-SPEECH-13 and -16): an interrupted answer leaves no stale action and
 * the next question is answered from the current bill; `*` pauses speech interpretation while the
 * keys keep working; 7 repeats with amounts from the latest state; a model timeout or a malformed
 * reply gives a short recovery prompt and no draft, with keypad options from the second in a row on;
 * and the keypad alone takes a correction from `#` through the readback and a fresh 1 to the fresh
 * total on 3, also right after a first failure, whose prompt did not name them.
 *
 * On the sample basket the total is 114000 paise; with the coffee at one it is 90000.
 */

endConversationsAfterEach();

const TOTAL = 114_000;
const TOTAL_WITH_ONE_COFFEE = 90_000;
const RICE_PRICE = 40_000;

/** A solo call on the sample basket. */
async function soloCall(): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  return conversation;
}

/** True when any of the utterances states the amount. */
function anySays(spoken: readonly string[], paise: number): boolean {
  return spoken.some((utterance) => saysAmount(utterance, paise));
}

describe('[T12] an interrupted answer in a whole call', () => {
  it('[T12] a price answer cut off by a new question leaves no stale action: the new question is answered from the bill as it is now (EC-SPEECH-16)', async () => {
    const conversation = await soloCall();
    conversation.model.answer(
      'how much is the rice',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    conversation.model.answer(
      'what is the total now',
      replyWith({ kind: 'query', field: 'total' }),
    );

    await say(conversation, 'how much is the rice');
    await wait(conversation, conversation.timing.coalesceMs);
    expect(
      anySays(conversation.call.utterances(), RICE_PRICE),
      'the price answer is being said',
    ).toBe(true);
    conversation.fake.register.setQuantity('COF-I', 1);

    const after = await spokenAfter(conversation, () =>
      sayOver(conversation, 'what is the total now'),
    );
    expect(anySays(after, TOTAL_WITH_ONE_COFFEE), 'the total as the register shows it now').toBe(
      true,
    );
    expect(anySays(after, TOTAL), 'never the total from before the change').toBe(false);
    expect(draftsMade(conversation.fake), 'no action follows').toEqual([]);
    expectNoCard(conversation);
  });

  it('[T12] a price question still with the model when the caller asks something else is dropped: only the new question is answered (TRD 9.1)', async () => {
    const conversation = await soloCall();
    conversation.model.answer(
      'how much is the rice',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref }), {
        delayMs: 2000,
      }),
    );
    conversation.model.answer('what is the total', replyWith({ kind: 'query', field: 'total' }));

    await say(conversation, 'how much is the rice');
    await wait(conversation, 200);
    expect(
      modelWasAsked(conversation, 'how much is the rice'),
      'the price question is with the model when the caller asks something else',
    ).toBe(true);
    // The drain after the new question runs well past the moment the price reply comes.
    const after = await spokenAfter(conversation, () => say(conversation, 'what is the total'));
    expect(anySays(after, TOTAL), 'the new question is answered').toBe(true);
    expect(
      anySays(conversation.call.utterances(), RICE_PRICE),
      'the late price is never said',
    ).toBe(false);
    expect(draftsMade(conversation.fake), 'no action follows').toEqual([]);
  });
});

describe('[T12] pause and repeat in a whole call', () => {
  it('[T12] star pauses speech interpretation: speech is not acted on, the keys still work, and star again restores speech (EC-PAUSE-01, EC-PAUSE-02, EC-PAUSE-04, EC-PAUSE-08)', async () => {
    const conversation = await soloCall();
    const { call } = conversation;

    const configsBefore = configs(call).length;
    const paused = await spokenAfter(conversation, () => press(conversation, '*'));
    expect(configs(call).slice(configsBefore), 'speech can no longer interrupt').toEqual([
      PAUSE_CONFIG,
    ]);
    expectPauseMessage(paused);

    const calls = conversation.model.calls;
    await spokenAfter(conversation, () => say(conversation, 'remove the coffee'));
    expect(conversation.model.calls, 'speech in pause never reaches the model').toBe(calls);
    expect(draftsMade(conversation.fake), 'speech in pause drafts nothing').toEqual([]);

    const total = await spokenAfter(conversation, () => press(conversation, '3'));
    expect(anySays(total, TOTAL), '3 still gives the total').toBe(true);

    const configsPaused = configs(call).length;
    await spokenAfter(conversation, () => press(conversation, '*'));
    expect(configs(call).slice(configsPaused), 'speech can interrupt again').toEqual([
      RESUME_CONFIG,
    ]);
    conversation.model.answer('what is the total', replyWith({ kind: 'query', field: 'total' }));
    const answer = await spokenAfter(conversation, () => say(conversation, 'what is the total'));
    expect(conversation.model.calls, 'speech is acted on again').toBe(calls + 1);
    expect(anySays(answer, TOTAL), 'and answered').toBe(true);
  });

  it('[T12] 7 repeats the total with the amount from the latest state (EC-SPEECH-13)', async () => {
    const conversation = await soloCall();
    const first = await spokenAfter(conversation, () => press(conversation, '3'));
    expect(anySays(first, TOTAL)).toBe(true);

    conversation.fake.register.setQuantity('COF-I', 1);
    await drain(conversation);
    const repeated = await spokenAfter(conversation, () => press(conversation, '7'));
    expect(anySays(repeated, TOTAL_WITH_ONE_COFFEE), 'the repeat speaks the new total').toBe(true);
    expect(anySays(repeated, TOTAL), 'not the earlier one').toBe(false);
    expect(conversation.model.calls, 'keys never go through the model').toBe(0);
    expectNoCard(conversation);
  });
});

interface BadReply {
  readonly what: string;
  readonly reply: (timing: Timing) => ModelReply;
}

/** The coffee's reference in what the call sent, or an empty string when it sent none. */
function coffeeRef(context: Parameters<ModelReply>[0]): string {
  return refsNaming(context, 'coffee')[0] ?? '';
}

const BAD_REPLIES: readonly BadReply[] = [
  { what: 'no reply within the model timeout', reply: (timing) => timesOut(timing) },
  {
    what: 'a removal that comes after the model timeout',
    reply: (timing) =>
      aboutItem('coffee', (ref) => ({ kind: 'removeDraft', ref }), {
        delayMs: timing.modelTimeoutMs + 1000,
      }),
  },
  { what: 'output that does not parse', reply: () => replyRaw(() => '{"kind": "removeDraft", ') },
  {
    what: 'an unknown property',
    reply: () =>
      replyRaw((context) => ({ kind: 'removeDraft', ref: coffeeRef(context), confirmed: true })),
  },
  {
    what: 'a kind outside the intent union',
    reply: () => replyRaw((context) => ({ kind: 'confirm', ref: coffeeRef(context) })),
  },
  {
    what: 'a quantity out of range',
    reply: () =>
      replyRaw((context) => ({
        kind: 'quantityDraft',
        ref: coffeeRef(context),
        absoluteQuantity: 150,
      })),
  },
  {
    what: 'a reference that was never sent',
    reply: () => (context) => ({
      kind: 'intent',
      intent: { kind: 'removeDraft', ref: outsideRef(context) },
    }),
  },
];

describe('[T12] recovery from the model in a whole call', () => {
  it.each(BAD_REPLIES)(
    '[T12] $what gives a short recovery prompt that names no key, the second in a row gives it with keypad options, and there is no draft (EC-MODEL-01 to EC-MODEL-06, EC-MODEL-08)',
    async ({ reply }) => {
      const conversation = await soloCall();
      expect(conversation.timing.modelTimeoutMs, 'the documented default').toBe(3000);
      conversation.model.answer('take the coffee off', reply(conversation.timing));

      for (const [index, time] of (['first', 'second in a row'] as const).entries()) {
        const spoken = await spokenAfter(conversation, () =>
          say(conversation, 'take the coffee off'),
        );
        expect(conversation.model.calls).toBe(index + 1);
        expectRecoveryPrompt(spoken, time);
        finishSpeech(conversation);
        await drain(conversation);
      }
      expect(draftsMade(conversation.fake), 'no draft').toEqual([]);
      expect(readbacksOf(conversation, COFFEE), 'nothing is read back').toEqual([]);
      expectNoCard(conversation);
    },
  );
});

describe('[T12] the keypad path in a whole call', () => {
  it('[T12] with the model timing out, the keypad alone takes a correction from the hash key through the readback and a fresh 1 to one card, with no model call; after the cashier applies it, 3 gives the fresh total (EC-PAUSE-12, EC-PAUSE-21, EC-MODEL-09)', async () => {
    const conversation = await soloCall();
    conversation.model.answerEverything(timesOut(conversation.timing));
    const recovery = await spokenAfter(conversation, () =>
      say(conversation, 'make the coffee one'),
    );
    expectRecoveryPrompt(recovery, 'first');
    expect(draftsMade(conversation.fake)).toEqual([]);
    const calls = conversation.model.calls;

    let offered = await spokenAfter(conversation, () => press(conversation, '#'));
    expectItemOffered(offered);
    expectKeysNamed(offered.join(' '), ['0'], 'the item list');
    // 2 moves to the next item until instant coffee is offered.
    for (let moves = 0; !wholeWords(COFFEE).test(offered.join(' ')); moves += 1) {
      if (moves === BASKET_ITEMS.length) throw new Error('The menu never offered instant coffee.');
      offered = await spokenAfter(conversation, () => press(conversation, '2'));
      expectItemOffered(offered);
    }
    const actions = await spokenAfter(conversation, () => press(conversation, '1'));
    expectKeysNamed(actions.join(' '), ['1', '2', '3', '4'], 'the action menu');
    const quantity = await spokenAfter(conversation, () => press(conversation, '1'));
    expectKeysNamed(quantity.join(' '), ['#'], 'the quantity prompt');

    await press(conversation, '1#');
    expectReadback(latestReadback(conversation, COFFEE).text, {
      item: COFFEE,
      counts: ['two', 'one'],
    });
    await press(conversation, '1');
    expectNoCard(conversation, 'a 1 during the readback sends nothing');
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    const request = expectCoffeeCard(conversation);
    expect(conversation.model.calls, 'the keypad path makes no model call').toBe(calls);

    cashierApplies(conversation, request, 'COF-I', 1);
    await drain(conversation);
    const total = await spokenAfter(conversation, () => press(conversation, '3'));
    expect(anySays(total, TOTAL_WITH_ONE_COFFEE), '3 gives the fresh total').toBe(true);
    expect(anySays(total, TOTAL), 'not the total from before the change').toBe(false);
    expect(conversation.model.calls, 'still no model call').toBe(calls);
  });
});
