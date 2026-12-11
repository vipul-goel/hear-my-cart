import { describe, expect, it } from 'vitest';

import type { ScriptedPlaybackTracker } from '../../../../src/voice/session/index.js';
import {
  QUESTION,
  SPEECH_DRAIN_MS,
  arm,
  createCalls,
  createDialogHarness,
  currentDraftId,
  discardCalls,
  expectKeysNamed,
  expectNothingSent,
  press,
  quantityChange,
  removalChange,
  say,
  sentences,
  spokenAfter,
  wait,
  type DialogHarness,
} from '../draft/dialog-harness.js';
import { wholeWords } from '../queries/spoken.js';

/*
 * Pause mode (docs/FEATURES.md, section 6.7, F03; docs/TEST_PLAN.md, T12): `*` pauses or resumes
 * speech interpretation. While paused, new speech is discarded and nothing is drafted or changed
 * from it, keys keep working, and an unsent draft ends. The pause message says that the microphone
 * may still send audio to the speech providers, and that alerts, which are switched by speech only,
 * cannot be changed while speech is paused.
 */

type Call = DialogHarness<ScriptedPlaybackTracker>;

const NEGATION = /\b(?:cannot|can['’]t|can not|unable)\b/i;
const CHANGING = /\b(?:chang\w*|switch\w*|turn\w*)\b/i;

/** Fails unless one of the texts is the pause message. */
function expectPauseMessage(texts: readonly string[]): void {
  const microphone = wholeWords('microphone');
  const message = texts.find((text) => microphone.test(text));
  expect(message, 'the pause message names the microphone').toBeDefined();
  const text = message ?? '';
  expect(text, 'the pause message names the speech providers').toMatch(
    wholeWords('speech providers'),
  );
  expect(
    sentences(text).some(
      (sentence) =>
        /\balerts?\b/i.test(sentence) && NEGATION.test(sentence) && CHANGING.test(sentence),
    ),
    'the pause message says that alerts cannot be changed while speech is paused',
  ).toBe(true);
}

/** A call whose alerts dialog follows the basket, with transcripts that would change it. */
function callWithAlerts(): Call {
  const h = createDialogHarness({ alerts: true, model: 'timeout' });
  h.flow.whenSaid('turn on repeat alerts', (session) => {
    h.dialogs.alerts.set({ repeats: true }, session);
  });
  h.flow.whenSaid('turn alerts off', (session) => {
    h.dialogs.alerts.set({ repeats: false, discounts: false }, session);
  });
  h.flow.whenSaid('remove the coffee', (session) => {
    h.flow.propose(removalChange(h.fake, 'COF-I'), session);
  });
  return h;
}

describe('[T12] pause mode', () => {
  it('[T12] star pauses speech interpretation, and the pause message names the microphone and the speech providers and says alerts cannot be changed while paused (EC-PAUSE-01)', () => {
    const h = createDialogHarness({ alerts: true });
    const mark = h.port.mark();
    press(h, '*');
    expect(h.session.paused()).toBe(true);
    wait(h, SPEECH_DRAIN_MS);
    expectPauseMessage(h.port.texts(mark));
  });

  it('[T12] while paused, speech is not acted on: no model call, no draft, and no change to the alerts (EC-PAUSE-02, EC-PAUSE-25)', () => {
    const h = callWithAlerts();
    say(h, 'turn on repeat alerts');
    wait(h, SPEECH_DRAIN_MS);
    const settings = h.dialogs.alerts.settings();
    expect(settings.repeats).toBe(true);

    press(h, '*');
    wait(h, SPEECH_DRAIN_MS);
    const turns = h.flow.speechTurns.length;
    const spoken = spokenAfter(h, () => {
      say(h, 'remove the coffee');
      say(h, 'turn alerts off');
    });

    expect(h.flow.speechTurns, 'no speech reached the call flow').toHaveLength(turns);
    expect(spoken, 'nothing is said in reply').toBe('');
    expect(h.intents.calls, 'no model call').toBe(0);
    expect(createCalls(h.fake), 'no draft').toEqual([]);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.dialogs.alerts.settings(), 'the alerts are unchanged').toEqual(settings);
  });

  it('[T12] star ends an unsent draft, and a later 1 sends nothing (EC-PAUSE-05, EC-PAUSE-06)', () => {
    const h = createDialogHarness({ propose: (fake) => quantityChange(fake, 'COF-I', 1) });
    const draftId = currentDraftId(h.fake);
    arm(h);
    press(h, '*');
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.endings.map((ending) => ending.reason)).toEqual(['paused']);
    expect(
      discardCalls(h.fake, draftId)
        .filter((call) => call.discarded)
        .map((call) => call.reason),
    ).toEqual(['paused']);
    expect(h.fake.draft.current()).toBeNull();
    press(h, '1');
    press(h, '*');
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    expectNothingSent(h);
  });

  it('[T12] keys keep working while paused: 3 reaches the call flow, and 7 and 0 are answered (EC-PAUSE-04)', () => {
    const h = createDialogHarness({ model: 'timeout' });
    press(h, '*');
    wait(h, SPEECH_DRAIN_MS);

    // The total itself is the controller's answer; the session's part is to hand the key over.
    press(h, '3');
    expect(h.flow.keys.at(-1), 'the key reaches the call flow while paused').toBe('3');
    const repeated = spokenAfter(h, () => {
      press(h, '7');
    });
    expect(repeated.trim(), '7 is answered').not.toBe('');
    const help = spokenAfter(h, () => {
      press(h, '0');
    });
    expectKeysNamed(help, ['*'], 'the help while paused');
    expect(h.session.paused(), 'the call is still paused').toBe(true);
    expect(h.intents.calls).toBe(0);
  });

  it('[T12] star again resumes speech interpretation and says so, and speech is acted on again (EC-PAUSE-08)', () => {
    const h = createDialogHarness();
    press(h, '*');
    wait(h, SPEECH_DRAIN_MS);
    say(h, QUESTION);
    const turns = h.flow.speechTurns.length;

    const resumed = spokenAfter(h, () => {
      press(h, '*');
    });
    expect(h.session.paused()).toBe(false);
    expect(resumed.trim(), 'the caller is told').not.toBe('');
    say(h, QUESTION);
    expect(h.flow.speechTurns, 'speech reaches the call flow again').toHaveLength(turns + 1);
  });
});
