import { INTENT_FAILURES } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import type { Beside, ClarifyQuestion, RecoveryReason } from '../types.js';
import { clarifyText, recoveryText, resolutionText, type FailureForm } from './spoken.js';

/*
 * The short recovery prompt, and the line after a second question back on the same task
 * (docs/FEATURES.md, F04; docs/TRD.md, section 9.4). Each has three forms. With no confirmation
 * waiting, the recovery prompt asks the caller to say it again the first time, and is followed by
 * the keypad options from the second failure in a row on; the line after a second question back is
 * followed by them in both. While a request read back or the offer to withdraw waits for its
 * answer, each is said alone: its question is read again right after the line, so the line names
 * no key and nothing that waits. Once the call has answered questions of the same sentence, the
 * recovery prompt is about the rest of it. Every expectation is the exact sentence.
 */

const FIRST_RECOVERY = "Sorry, I didn't catch that. Please say it again.";
const LATER_RECOVERY =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const NOTHING_WAITING_KEYPAD =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';

/** While a confirmation waits. */
const ALONE = {
  /** The recovery prompt, for every reason the model fails for. */
  recovery: "Sorry, I didn't catch that.",
  /** The line after a second question back on the same task. */
  keypad: 'You can use the keypad instead.',
} as const;

const FORMS: readonly FailureForm[] = ['first', 'later', 'waiting'];
const REASONS: readonly RecoveryReason[] = [...INTENT_FAILURES, 'clarificationLimit'];

const NAMES_A_KEY = /\d|\bpress\b|\bkey\b|\bkeypad\b|\bhash\b|\bstar\b/i;

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
const VIEW = fakes.query.view();

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

describe('[T12] the recovery prompt and the line after two questions back', () => {
  it('[T12] the first failure in a row, with no confirmation waiting: the caller is asked to say it again, and no key is named, for every reason the model fails for', () => {
    for (const failure of INTENT_FAILURES) {
      expect(recoveryText(failure, 'first'), failure).toBe(FIRST_RECOVERY);
      expect(recoveryText(failure, 'first'), failure).not.toMatch(NAMES_A_KEY);
    }
  });

  it('[T06][T12] from the second failure in a row on, with no confirmation waiting: the keypad menu and help, which is also the form when none is given', () => {
    for (const failure of INTENT_FAILURES) {
      expect(recoveryText(failure, 'later'), failure).toBe(LATER_RECOVERY);
      expect(recoveryText(failure), failure).toBe(LATER_RECOVERY);
    }
  });

  it('[T06][T12] the line after two questions back names the keypad menu and help with no confirmation waiting, whatever came before it', () => {
    expect(recoveryText('clarificationLimit', 'first')).toBe(NOTHING_WAITING_KEYPAD);
    expect(recoveryText('clarificationLimit', 'later')).toBe(NOTHING_WAITING_KEYPAD);
    expect(recoveryText('clarificationLimit')).toBe(NOTHING_WAITING_KEYPAD);
  });

  it('[T06] while a request read back or the offer to withdraw waits for its answer: each line alone, the same for every reason the model fails for', () => {
    for (const failure of INTENT_FAILURES) {
      expect(recoveryText(failure, 'waiting'), failure).toBe(ALONE.recovery);
    }
    expect(recoveryText('clarificationLimit', 'waiting')).toBe(ALONE.keypad);
  });

  it('[T06] while a confirmation waits, neither line names a key or says that anything waits', () => {
    for (const reason of REASONS) {
      const line = recoveryText(reason, 'waiting');
      expect(line, reason).not.toMatch(/\d|\bpress\b|\bkey\b|\bstar\b/i);
      expect(line, reason).not.toMatch(/\bwaiting\b|\brequest\b|\boffer\b/i);
    }
  });
});

describe('[T06] the words for a resolution the resolver words itself', () => {
  it('[T06] the recovery prompt is worded in the form it is said in, and as a later failure when none is given', () => {
    for (const reason of REASONS) {
      for (const form of FORMS) {
        expect(resolutionText(VIEW, { kind: 'recover', reason }, form)).toBe(
          recoveryText(reason, form),
        );
      }
      expect(resolutionText(VIEW, { kind: 'recover', reason })).toBe(recoveryText(reason, 'later'));
    }
  });

  it('[F04] once questions of the same sentence were answered, the recovery prompt is about the rest of it, in every form; requests that were only left, and the line after two questions back, change nothing', () => {
    const answered = {
      questions: [{ ask: 'total', of: 'all', items: [], number: 0 }],
      more: false,
      left: [],
    } as const satisfies Beside;
    const left = {
      questions: [],
      more: false,
      left: [{ what: 'remove', item: itemOf('TEA') }],
    } as const satisfies Beside;
    const words = {
      first: "I didn't catch the rest. Please say it again.",
      later: "I didn't catch the rest. Press the hash key for the keypad menu, or 0 for help.",
      waiting: "I didn't catch the rest.",
    } as const;
    for (const reason of INTENT_FAILURES) {
      for (const form of FORMS) {
        expect(
          resolutionText(VIEW, { kind: 'recover', reason, beside: answered }, form),
          `${reason}, ${form}`,
        ).toBe(words[form]);
        expect(resolutionText(VIEW, { kind: 'recover', reason, beside: left }, form)).toBe(
          recoveryText(reason, form),
        );
      }
    }
    for (const form of FORMS) {
      expect(
        resolutionText(
          VIEW,
          { kind: 'recover', reason: 'clarificationLimit', beside: answered },
          form,
        ),
      ).toBe(recoveryText('clarificationLimit', form));
    }
  });

  it('[T06] a question back is worded the same whether a confirmation waits or not', () => {
    const coffee = itemOf('COF-I');
    const questions: readonly ClarifyQuestion[] = [
      { kind: 'howManyRemain', item: coffee },
      { kind: 'whichItem', items: [coffee, itemOf('TEA')] },
    ];
    for (const question of questions) {
      const words = clarifyText(question);
      for (const form of FORMS) {
        expect(resolutionText(VIEW, { kind: 'clarify', question }, form)).toBe(words);
      }
      expect(resolutionText(VIEW, { kind: 'clarify', question })).toBe(words);
    }
    expect(clarifyText({ kind: 'howManyRemain', item: coffee })).toBe('How many should remain?');
  });
});
