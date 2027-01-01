import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  DIAGNOSIS,
  aboutItem,
  dialIn,
  draftsMade,
  endConversationsAfterEach,
  expectNoCard,
  modelWasAsked,
  replyWith,
  say,
  spokenAfter,
  startSolo,
  wholeWords,
  type Conversation,
} from './conversation-call.js';

/*
 * Watches and alerts in a whole call (docs/FEATURES.md, F03 and section 6.6; docs/TEST_PLAN.md,
 * T05; docs/EDGE_CASES.md, EC-SPEECH), for a caller who has turned the reading of the bill off:
 * routine scans are silent unless the caller opted in; a watched item's change gives one neutral
 * alert, and scans of other goods give none; one logical change gives one announcement even when a
 * watch and repeat alerts both match; repeat alerts are switched on and off by speech, and on opt-in
 * the repeats already present are mentioned once. Alerts go through the call's own speech queue and
 * never through the language model.
 *
 * A register event delivered twice is checked where the real query facade is in place, in the
 * dialog's alert specification (apps/server/test/spec/dialog/alerts/alerts.test.ts): the fake
 * facades deliver each register change exactly once.
 */

endConversationsAfterEach();

const FOLLOW_THE_COFFEE = 'follow the coffee';
const REPEAT_ALERTS_ON = 'turn on repeat alerts';
const REPEAT_ALERTS_OFF = 'turn off repeat alerts';

/**
 * A solo call on the sample basket whose model understands following and the alert switches. Nothing
 * of its bill is read by itself any more: while every change is read, an alert adds nothing.
 */
async function soloCall(): Promise<Conversation> {
  const conversation = await dialIn({ readsNothing: true });
  await startSolo(conversation);
  conversation.model.answer(
    FOLLOW_THE_COFFEE,
    aboutItem('coffee', (ref) => ({ kind: 'watch', ref })),
  );
  conversation.model.answer(REPEAT_ALERTS_ON, replyWith({ kind: 'alerts', repeats: true }));
  conversation.model.answer(REPEAT_ALERTS_OFF, replyWith({ kind: 'alerts', repeats: false }));
  return conversation;
}

/** Fails unless the utterances are one neutral alert that names the item and the count. */
function expectOneNeutralAlert(
  spoken: readonly string[],
  expected: { readonly item: string; readonly count: string },
): void {
  expect(spoken, 'one announcement').toHaveLength(1);
  const [alert = ''] = spoken;
  expect(alert, 'the alert names the item').toMatch(wholeWords(expected.item));
  expect(alert, 'the alert states what the register shows').toMatch(wholeWords(expected.count));
  expect(alert, 'the alert diagnoses no mistake').not.toMatch(DIAGNOSIS);
}

describe('[T05] watches and alerts in a whole call', () => {
  it('[T05] while the coffee is followed, scans of tea and bread give no alert and a coffee scan gives one neutral alert (EC-SPEECH-04)', async () => {
    const conversation = await soloCall();
    const { register } = conversation.fake;
    await spokenAfter(conversation, () => say(conversation, FOLLOW_THE_COFFEE));
    const calls = conversation.model.calls;

    const others = await spokenAfter(conversation, () => {
      register.scan('TEA');
      register.scan('BRD');
    });
    expect(others, 'scans of other goods give no alert').toEqual([]);

    const change = await spokenAfter(conversation, () => {
      register.scan('COF-I');
    });
    expectOneNeutralAlert(change, { item: COFFEE, count: 'three' });
    expect(conversation.model.calls, 'alerts never go through the model').toBe(calls);
    expect(draftsMade(conversation.fake), 'nothing is drafted').toEqual([]);
  });

  it('[T05] with the coffee followed and repeat alerts on, one coffee scan gives one announcement, not two (EC-SPEECH-05)', async () => {
    const conversation = await soloCall();
    const optIn = await spokenAfter(conversation, () => say(conversation, REPEAT_ALERTS_ON));
    expect(optIn.join(' '), 'repeat alerts are on: the coffee at two is mentioned').toMatch(
      wholeWords(COFFEE),
    );
    await spokenAfter(conversation, () => say(conversation, FOLLOW_THE_COFFEE));
    expect(modelWasAsked(conversation, FOLLOW_THE_COFFEE), 'the coffee is followed too').toBe(true);

    const change = await spokenAfter(conversation, () => {
      conversation.fake.register.scan('COF-I');
    });
    expectOneNeutralAlert(change, { item: COFFEE, count: 'three' });
    expectNoCard(conversation);
  });

  it('[T05] repeat alerts are off until the caller turns them on, which mentions the two packets of instant coffee once; then a repeat gives one alert, a first scan none, and once they are off again a repeat gives none (EC-SPEECH-01, EC-SPEECH-03, F03)', async () => {
    const conversation = await soloCall();
    const { register } = conversation.fake;

    const whileOff = await spokenAfter(conversation, () => {
      register.scan('BRD');
    });
    expect(whileOff, 'with alerts off, a repeat scan produces no speech').toEqual([]);

    const optIn = await spokenAfter(conversation, () => say(conversation, REPEAT_ALERTS_ON));
    const mentions = optIn.filter((utterance) => wholeWords(COFFEE).test(utterance));
    expect(mentions, 'the coffee already present is mentioned once').toHaveLength(1);
    expect(mentions.join(' '), 'with its quantity').toMatch(wholeWords('two'));

    const repeat = await spokenAfter(conversation, () => {
      register.scan('TEA');
    });
    expectOneNeutralAlert(repeat, { item: 'tea', count: 'two' });

    const firstScan = await spokenAfter(conversation, () => {
      register.scan('COF-F');
    });
    expect(firstScan, 'a routine first scan is silent').toEqual([]);

    await spokenAfter(conversation, () => say(conversation, REPEAT_ALERTS_OFF));
    const offAgain = await spokenAfter(conversation, () => {
      register.scan('RIC');
    });
    expect(offAgain, 'with repeat alerts off again, a repeat scan produces no speech').toEqual([]);
    expectNoCard(conversation);
  });
});
