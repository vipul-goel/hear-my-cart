import { describe, expect, it } from 'vitest';

import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import {
  QUESTION,
  SPEECH_DRAIN_MS,
  createDialogHarness,
  expectKeysNamed,
  press,
  say,
  spokenAfter,
  wait,
  type DialogHarness,
} from '../draft/dialog-harness.js';
import { inWords, normalised } from '../queries/spoken.js';

/*
 * Help and repeat work without the language model (docs/FEATURES.md, F03 and section 6.6;
 * docs/TEST_PLAN.md, T12): 0 says the keys of where the call is, and 7 says the last answer again
 * with its amounts from the latest state. In these tests the fake model would only time out.
 */

function totalOf(h: DialogHarness): number {
  const view = h.fake.query.view();
  if (!view.available) throw new Error(`The view is unavailable: ${view.reason}.`);
  return view.totalPaise;
}

describe('[T12] help and repeat without the model', () => {
  it('[T12] 7 repeats the last answer with amounts from the latest state (EC-SPEECH-13)', () => {
    const h = createDialogHarness({ model: 'timeout' });
    // Standing in for the controller: the answer to a question about the total, rendered when sent.
    h.flow.whenSaid(QUESTION, (session) => {
      session.speech.say({
        priority: 'answer',
        render: () => queryAnswer(h.facades.query.view(), { field: 'total' }),
      });
    });
    const before = totalOf(h);
    const answer = spokenAfter(h, () => {
      say(h, QUESTION);
    });
    expect(normalised(answer)).toContain(inWords(before));

    h.fake.register.setQuantity('COF-I', 1);
    const after = totalOf(h);
    expect(after).not.toBe(before);
    wait(h, SPEECH_DRAIN_MS);

    const repeated = spokenAfter(h, () => {
      press(h, '7');
    });
    expect(normalised(repeated), 'the repeat speaks the new total').toContain(inWords(after));
    expect(normalised(repeated), 'the repeat does not speak the earlier total').not.toContain(
      inWords(before),
    );
    expect(h.intents.calls, 'no model call').toBe(0);
  });

  it('[T12] 0 says the keys of the linked call, with no model call', () => {
    const h = createDialogHarness({ model: 'timeout' });
    const help = spokenAfter(h, () => {
      press(h, '0');
    });
    expectKeysNamed(help, ['3', '4', '5', '6', '7', '*', '#'], 'the help');
    expect(h.intents.calls, 'no model call').toBe(0);
  });
});
