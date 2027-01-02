import { describe, expect, it } from 'vitest';

import { RESOLUTION_LOG_MESSAGE, recoveryText, resolutionText } from './index.js';
import { CLARIFY, checkEveryHarness, harness, whichItem, type Answer } from './test-support.js';

/*
 * Words in which the intent provider finds no sense (docs/FEATURES.md, F04): the caller is asked to
 * say it again, with the recovery prompt and its steps, and no item is asked about. It is no failure
 * of the provider, and the log says so. A reply that asks for a clarification is still a question
 * back about the item.
 */

checkEveryHarness();

const NONSENSE: Answer = () => ({ kind: 'nonsense' });
const NOT_UNDERSTOOD = { kind: 'recover', reason: 'notUnderstood' } as const;

describe('[F04] words that make no sense', () => {
  it.each(['Frobnicate quuxly.', 'Ladder purple seventeen yesterday fork.', 'The of and under.'])(
    '[F04] "%s" gets the recovery prompt, and no question about an item',
    async (words) => {
      const h = harness({ answer: NONSENSE });
      const resolution = await h.say(words);
      expect(resolution).toEqual(NOT_UNDERSTOOD);
      expect(resolutionText(h.facades.query.view(), resolution, 'first')).toBe(
        "Sorry, I didn't catch that. Please say it again.",
      );
    },
  );

  it('[F04] the prompt goes through the same forms as for a reply that cannot be used', () => {
    for (const form of ['first', 'later', 'waiting'] as const) {
      expect(recoveryText('notUnderstood', form)).toBe(recoveryText('invalid', form));
      expect(recoveryText('notUnderstood', form, true)).toBe(recoveryText('invalid', form, true));
    }
  });

  it('[F04] it is logged as words that were not understood, and not as a failure of the provider', async () => {
    const h = harness({ answer: NONSENSE });
    await h.say('Frobnicate quuxly.');
    const [line] = h.capture.records().filter(({ msg }) => msg === RESOLUTION_LOG_MESSAGE);
    expect(line).toMatchObject({ resolution: 'recover', reason: 'notUnderstood' });
  });

  it('[F04] with no facts about the bill it is the same prompt', async () => {
    const h = harness({ answer: NONSENSE });
    h.act((facades) => {
      facades.register.setAvailability('stale');
    });
    expect(await h.say('Frobnicate quuxly.')).toEqual(NOT_UNDERSTOOD);
  });

  it('[F04] a question of the call stays open after it, and its answer still counts', async () => {
    const h = harness();
    h.answer(() => CLARIFY);
    const asked = await h.say('The coffee.');
    expect(asked.kind).toBe('clarify');
    h.answer(NONSENSE);
    expect(await h.say('Frobnicate quuxly.')).toEqual(NOT_UNDERSTOOD);
    h.answer(() => CLARIFY);
    // A second question back on the same task is the keypad offer: the first one was still open.
    expect(await h.say('Hmm.')).toMatchObject({ kind: 'recover', reason: 'clarificationLimit' });
  });

  it('[F04] an answer that declines a question of the call declines it, whatever the reply makes of it', async () => {
    const h = harness();
    h.answer(() => CLARIFY);
    await h.say('The coffee.');
    h.answer(NONSENSE);
    expect(await h.say('No.')).toMatchObject({ kind: 'refuse', reason: 'declined' });
  });

  it('[F04] a reply that asks for a clarification still asks which item, word for word', async () => {
    const h = harness({ answer: () => CLARIFY });
    const resolution = await h.say('Frobnicate quuxly.');
    expect(resolution).toEqual(whichItem([]));
    expect(h.words(resolution)).toBe('Which item do you mean?');
  });
});
