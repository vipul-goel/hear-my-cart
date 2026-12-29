import { describe, expect, it } from 'vitest';

import { codePrompt } from '../../templates/pairing/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { NO_ACTION_PROMPT_INTERVAL_MS } from '../types.js';
import { WELCOME_GOODBYE, estimatedSpeakingMs, notUnderstoodAtWelcome } from '../welcome/index.js';
import { CONNECTED, SOLO_NOT_STARTED, SOLO_STARTED } from './words.js';
import { createConversation } from './index.js';
import {
  STOPPED_REQUEST,
  WELCOME_SILENCE_MS,
  WELCOME_TO_GOODBYE_MS,
  conversationHarness,
  type ConversationHarness,
} from './test-support.js';

/*
 * The start of a call: the welcome, the choice of a mode, and everything at the welcome that does
 * not choose one, on a real call session with the fake facades of a new call (no basket yet).
 *
 * Time on the fake scheduler moves by exactly the estimated speaking time of each line: the welcome
 * menu's silence starts at the estimated end of the latest line said at the welcome.
 */

const WELCOME_NO_ACTION = 'That key does nothing here. Press 0 to hear the choices again.';

const WELCOME_MS = estimatedSpeakingMs(welcome());
const CHOICES_MS = estimatedSpeakingMs(welcomeChoices());
const NO_ACTION_MS = estimatedSpeakingMs(WELCOME_NO_ACTION);

/** Nothing is said up to 1 ms before `ms` from now, and `words` exactly then. */
async function saysAt(h: ConversationHarness, ms: number, words: readonly string[]): Promise<void> {
  await h.settle(ms - 1);
  expect(h.fresh()).toEqual([]);
  await h.settle(1);
  expect(h.fresh()).toEqual(words);
}

describe('[T01][F01] the welcome of a call', () => {
  it('[T01][F01] a new call hears the welcome first, at the answer priority, in the menu input', async () => {
    const h = conversationHarness();
    await h.settle();
    expect(h.said()).toEqual([welcome()]);
    expect(h.queued.map((utterance) => utterance.priority)).toEqual(['answer']);
    expect(h.inputMode()).toBe('menu');
    expect(
      h.flow.prompts.consentUncertain === sessionPrompts.consentUncertain,
      'the uncertain-consent line is the session prompts’ own',
    ).toBe(true);
    expect(
      h.flow.prompts.feedLoss === sessionPrompts.feedLoss,
      'the feed-loss line is the session prompts’ own',
    ).toBe(true);
    // The line that stops the replays is the conversation's own: what to say, then the key.
    expect(
      h.flow.prompts.readbackStopped('draft'),
      'the stopped-readback line at the welcome',
    ).toBe(STOPPED_REQUEST);
    expect(h.intents.calls).toBe(0);
  });

  it('[T01][F01] 0 says the choices again', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    h.press('0');
    await h.settle();
    expect(h.fresh()).toEqual([welcomeChoices()]);
    h.press('0');
    await h.settle();
    expect(h.fresh()).toEqual([welcomeChoices()]);
  });

  it('[T01][F01] with no choice the choices are said again 8 seconds after the estimated end of the welcome, then of each repeat, twice; then goodbye and the call ends', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    await saysAt(h, WELCOME_MS + WELCOME_SILENCE_MS, [welcomeChoices()]);
    await saysAt(h, CHOICES_MS + WELCOME_SILENCE_MS, [welcomeChoices(true)]);
    expect(h.types().at(-1)).toBe('text');
    const lastRepeatMs = estimatedSpeakingMs(welcomeChoices(true));
    await saysAt(h, lastRepeatMs + WELCOME_SILENCE_MS, [WELCOME_GOODBYE]);
    expect(h.types().at(-1)).toBe('end');
    // Keys after the goodbye change nothing and say nothing.
    h.press('105');
    await h.settle(WELCOME_TO_GOODBYE_MS * 2);
    expect(h.fresh()).toEqual([]);
    expect(h.fakes.calls).toEqual([]);
    expect(h.intents.calls).toBe(0);
  });

  it('[T01][F01] any other key gets the fixed prompt for a key with no action, and the wait starts again from the estimated end of the prompt', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    await h.settle(WELCOME_MS + 2_000);
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([WELCOME_NO_ACTION]);
    await saysAt(h, NO_ACTION_MS + WELCOME_SILENCE_MS, [welcomeChoices()]);
  });

  it('[T01][F01] a key with no action pressed while the welcome is still estimated to be playing: its prompt counts after the welcome', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    await h.settle(6_000);
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([WELCOME_NO_ACTION]);
    await saysAt(h, WELCOME_MS + NO_ACTION_MS + WELCOME_SILENCE_MS - 6_000, [welcomeChoices()]);
  });

  it('[T01][F01] a key with no action whose prompt is not due again starts the wait again from the key', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    await h.settle(WELCOME_MS + 2_000);
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([WELCOME_NO_ACTION]);
    // Once the prompt has been said, and within ten seconds of it: no prompt, and the wait starts
    // again from this key.
    expect(NO_ACTION_MS + 1_000).toBeLessThan(NO_ACTION_PROMPT_INTERVAL_MS);
    await h.settle(NO_ACTION_MS + 1_000);
    h.press('6');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    await saysAt(h, WELCOME_SILENCE_MS, [welcomeChoices()]);
  });

  it('[T01][F01] every key but 0, 1 and 2 has no action at the welcome, and none reaches a facade', async () => {
    for (const key of ['3', '4', '5', '6', '7', '8', '9', '*', '#']) {
      const h = conversationHarness();
      await h.settle();
      h.fresh();
      h.press(key);
      await h.settle();
      expect(h.fresh(), key).toEqual([WELCOME_NO_ACTION]);
      expect(h.fakes.calls, key).toEqual([]);
      expect(h.inputMode(), key).toBe('menu');
    }
  });

  it('[T01] speech before a mode is chosen never reaches the model: a fixed prompt, the turn is worked out, and the wait starts again from the estimated end of the prompt', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    await h.settle(WELCOME_MS + 1_000);
    h.speak('what is my total');
    await h.settle();
    expect(h.fresh()).toEqual([notUnderstoodAtWelcome()]);
    expect(h.intents.calls).toBe(0);
    expect(h.turns).toHaveLength(1);
    expect(h.understood).toEqual([h.turns[0]?.turn]);
    // A partial prompt is not a turn: nothing is said for it, and the wait runs on from the
    // estimated end of the prompt for the final one.
    await h.settle(1_000);
    h.speak('remove the', false);
    await h.settle();
    expect(h.fresh()).toEqual([]);
    await saysAt(h, estimatedSpeakingMs(notUnderstoodAtWelcome()) + WELCOME_SILENCE_MS - 1_000, [
      welcomeChoices(),
    ]);
    expect(h.turns).toHaveLength(1);
    expect(h.intents.calls).toBe(0);
  });
});

describe('[F01] 1: a solo demo', () => {
  it('[F01] 1 starts the solo demo through the session facade, with the simulated-cashier line', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([SOLO_STARTED]);
    expect(SOLO_STARTED).toContain('solo demo');
    expect(SOLO_STARTED).toContain('cashier is simulated');
    expect(h.trace.filter((entry) => entry.startsWith('facade'))).toEqual([
      'facade session.startSolo',
    ]);
    expect(h.fakes.session.standing().state).toBe('solo');
    // The linked call of a solo demo: open conversation, and the welcome is over.
    expect(h.inputMode()).toBe('conversation');
    await h.settle(WELCOME_TO_GOODBYE_MS * 2);
    expect(h.fresh()).toEqual([]);
    expect(h.intents.calls).toBe(0);
  });

  it('[F01] a solo demo that does not start says so and offers the choices again; both lines count before the next repeat', async () => {
    // A call whose facades are already linked to a lane cannot start a solo demo.
    const h = conversationHarness({ start: 'linked' });
    await h.settle();
    h.fresh();
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([SOLO_NOT_STARTED, welcomeChoices()]);
    expect(h.inputMode()).toBe('menu');
    // The welcome is still estimated to be playing: both lines count after it.
    await saysAt(
      h,
      WELCOME_MS + estimatedSpeakingMs(SOLO_NOT_STARTED) + CHOICES_MS + WELCOME_SILENCE_MS,
      [welcomeChoices()],
    );
  });
});

describe('[F01] 2: the staffed checkout', () => {
  it('[F01] on a new call, 2 opens the code entry with its prompt and pairs nothing; the welcome says nothing more, and 1 is a digit of the code', async () => {
    const h = conversationHarness();
    await h.settle();
    h.fresh();
    await h.settle(WELCOME_MS);
    h.press('2');
    await h.settle();
    expect(h.fresh()).toEqual([codePrompt()]);
    expect(h.trace.filter((entry) => entry.startsWith('facade'))).toEqual([]);
    expect(h.fakes.calls).toEqual([]);
    expect(h.fakes.session.standing().state).toBe('unpaired');
    expect(h.inputMode()).toBe('codeDigits');
    expect(h.intents.calls).toBe(0);
    // The welcome waits no more: no repeat of the choices and no goodbye in the whole time they
    // would take, and 1 is a digit of the code, which says nothing.
    await saysAt(h, WELCOME_TO_GOODBYE_MS, []);
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[F01] a call already linked to its lane is connected at once on 2', async () => {
    const h = conversationHarness({ start: 'linked' });
    await h.settle();
    h.fresh();
    h.press('2');
    await h.settle();
    expect(h.fresh()).toEqual([CONNECTED]);
    expect(h.inputMode()).toBe('conversation');
    expect(h.fakes.calls).toEqual([]);
    await h.settle(WELCOME_TO_GOODBYE_MS * 2);
    expect(h.fresh()).toEqual([]);
  });
});

describe('[F10] the conversation as built for a call', () => {
  it('[F10] createConversation gives the welcome and runs the solo demo with no model', async () => {
    const h = conversationHarness({ flow: createConversation });
    await h.settle();
    h.press('1');
    await h.settle();
    h.press('3');
    await h.settle();
    const said = h.said();
    expect(said.slice(0, 2)).toEqual([welcome(), SOLO_STARTED]);
    expect(said).toHaveLength(3);
    expect(said[2]).toMatch(/rupees/);
    expect(h.intents.calls).toBe(0);
  });
});
