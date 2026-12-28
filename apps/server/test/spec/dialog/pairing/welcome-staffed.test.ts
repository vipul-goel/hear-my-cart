import { describe, expect, it } from 'vitest';

import type { ConversationHarness } from '../../../../src/voice/dialog/controller/test-support.js';
import { WELCOME_SILENCE_MS } from '../../../../src/voice/dialog/controller/test-support.js';
import {
  WELCOME_GOODBYE,
  estimatedSpeakingMs,
  notUnderstoodAtWelcome,
} from '../../../../src/voice/dialog/welcome/index.js';
import { welcome, welcomeChoices } from '../../../../src/voice/templates/welcome.js';
import {
  CODE_PROMPT,
  COFFEE_QUESTION,
  LONG_MS,
  WELCOME_NO_ACTION,
  atWelcome,
  callsOf,
  expectNothingAboutBasket,
  pairingCall,
} from './pairing-support.js';

/*
 * The welcome of a call, up to the start of the staffed path (docs/FEATURES.md, F01, its acceptance
 * criteria 2, 14 and 15, and section 6.2; docs/TEST_PLAN.md, T01; docs/EDGE_CASES.md, EC-PAIR-01,
 * EC-PAIR-02, EC-PAIR-32 and EC-PAIR-33).
 *
 * The welcome offers two words to say, for the demo and for a code from the cashier. 1 chooses the
 * demo, 2 the staffed checkout, and 0 says the choices again. Any other key gets the fixed prompt
 * for a key with no action and chooses no mode. With no choice, the choices are said again after 8
 * seconds of silence, the second time with 1 and 2 named; after two unanswered repeats the call
 * says goodbye and ends. Speech that chooses nothing gets a fixed prompt, and none reaches the
 * model. 2 on a new call starts the code entry with its prompt, and nothing more is said before the
 * first digit.
 *
 * The silence is counted from the estimated end of the line said before it, as the welcome menu
 * estimates it.
 */

const WELCOME_MS = estimatedSpeakingMs(welcome());
const CHOICES_MS = estimatedSpeakingMs(welcomeChoices());
const LAST_CHOICES_MS = estimatedSpeakingMs(welcomeChoices(true));

/** Nothing is said up to 1 ms before `ms` from now, and exactly `lines` then. */
async function saysAt(h: ConversationHarness, ms: number, lines: readonly string[]): Promise<void> {
  await h.settle(ms - 1);
  expect(h.fresh(), `what is said up to ${String(ms - 1)} ms`).toEqual([]);
  await h.settle(1);
  expect(h.fresh(), `what is said at ${String(ms)} ms`).toEqual(lines);
}

/** Every key at the welcome other than 0, 1 and 2. */
const OTHER_KEYS = ['3', '4', '5', '6', '7', '8', '9', '*', '#'] as const;

describe('[T01][F01] the welcome before a mode is chosen', () => {
  it('[T01][F01] a new call hears the welcome, with the choices, and nothing else; it is in the menu input and nothing is looked up', async () => {
    const call = pairingCall();
    await call.h.settle();
    expect(call.h.said(), 'what the caller hears').toEqual([welcome()]);
    expect(call.h.inputMode(), 'the input').toBe('menu');
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);
    expect(call.h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, call.h.said());
  });

  it.each(OTHER_KEYS)(
    '[T01][F01] the key %s at the welcome gets the fixed prompt for a key with no action and chooses no mode: the call stays at the welcome, where 0 then says the choices',
    async (key) => {
      const call = await atWelcome();
      const { h } = call;

      h.press(key);
      await h.settle();
      expect(h.fresh(), 'what the key gets').toEqual([WELCOME_NO_ACTION]);
      expect(h.inputMode(), 'the input').toBe('menu');
      expect(call.fakes.session.standing(), 'the call').toEqual({
        state: 'unpaired',
        failedAttempts: 0,
      });
      expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);

      h.press('0');
      await h.settle();
      expect(h.fresh(), 'what 0 gets after it').toEqual([welcomeChoices()]);
      expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);
      expect(h.intents.calls, 'the model calls').toBe(0);
    },
  );

  it('[T01][F01] with no choice the choices are said again 8 seconds after the welcome, then 8 seconds after the repeat; after the second unanswered repeat the call says goodbye and ends', async () => {
    const call = await atWelcome();
    const { h } = call;

    await saysAt(h, WELCOME_MS + WELCOME_SILENCE_MS, [welcomeChoices()]);
    await saysAt(h, CHOICES_MS + WELCOME_SILENCE_MS, [welcomeChoices(true)]);
    expect(h.types().includes('end'), 'the call has ended after one repeat').toBe(false);
    await saysAt(h, LAST_CHOICES_MS + WELCOME_SILENCE_MS, [WELCOME_GOODBYE]);
    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows the goodbye').toEqual([]);
    expect(
      h.types().filter((type) => type === 'end'),
      'the end of the call',
    ).toHaveLength(1);
    expect(h.types().at(-1), 'the last message').toBe('end');
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });

  it('[T01][F01] speech at the welcome gets the welcome’s fixed line, is never sent to the model, and chooses nothing: 2 then starts the code entry', async () => {
    const call = await atWelcome();
    const { h } = call;

    h.speak(COFFEE_QUESTION);
    await h.settle();
    expect(h.fresh(), 'what the speech gets').toEqual([notUnderstoodAtWelcome()]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expect(h.inputMode(), 'the input').toBe('menu');
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);

    h.press('2');
    await h.settle();
    expect(h.fresh(), 'what 2 gets').toEqual([CODE_PROMPT]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });
});

describe('[T01][F01] 2 at the welcome starts the code entry', () => {
  it('[T01][F01] 2 on a new call: the prompt for the code, alone, in the code entry; nothing is looked up, and nothing more is said before the first digit', async () => {
    const call = await atWelcome();
    const { h } = call;

    h.press('2');
    await h.settle();
    expect(h.fresh(), 'what 2 gets').toEqual([CODE_PROMPT]);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);

    await h.settle(LONG_MS);
    expect(h.fresh(), 'what follows by itself').toEqual([]);
    expect(h.types().includes('end'), 'the call has ended').toBe(false);
    expect(callsOf(call.fakes), 'the pairing calls').toEqual([]);
    expect(h.intents.calls, 'the model calls').toBe(0);
    expectNothingAboutBasket(call, h.said());
  });
});
