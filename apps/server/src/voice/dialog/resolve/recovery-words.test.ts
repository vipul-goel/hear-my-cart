import { INTENT_FAILURES } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import type { WaitingStage, WaitingSubject } from '../draft/waiting.js';
import type { ClarifyQuestion, RecoveryReason } from '../types.js';
import { clarifyText, recoveryText, resolutionText, type WaitingConfirmation } from './spoken.js';

/*
 * The short recovery prompt, and the line after a second question back on the same task
 * (docs/FEATURES.md, F04; docs/TRD.md, section 9.4). With nothing waiting for a key, each is
 * followed by the keypad options. While a request read back or the offer to withdraw waits for its
 * key, each is worded by the state the confirmation is in when the line is said, and offers only
 * keys that act then: never 1, since the caller's words hold the confirmation, and never 0, and the
 * hash key only once the replays have stopped. Every expectation is the exact sentence.
 */

const NOTHING_WAITING_RECOVERY =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const NOTHING_WAITING_KEYPAD =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';

interface Lines {
  /** The recovery prompt, for every reason the model fails for. */
  readonly recovery: string;
  /** The line after a second question back on the same task. */
  readonly keypad: string;
}

const WHILE_WAITING: Readonly<Record<WaitingSubject, Readonly<Record<WaitingStage, Lines>>>> = {
  draft: {
    armed: {
      recovery:
        "Sorry, I didn't catch that. Press 7 to hear your request again, or 2 to cancel it.",
      keypad:
        'You can use the keypad instead. The hash key opens the keypad menu once your request is sent or cancelled. Press 7 to hear your request again, or 2 to cancel it.',
    },
    stopped: {
      recovery:
        "Sorry, I didn't catch that. Press 7 to hear your request again, or 2 to cancel it.",
      keypad:
        'You can use the keypad instead. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
    },
    reading: {
      recovery: "Sorry, I didn't catch that.",
      keypad:
        'You can use the keypad instead. The hash key opens the keypad menu once your request is sent or cancelled.',
    },
  },
  withdrawal: {
    armed: {
      recovery:
        "Sorry, I didn't catch that. Press 7 to hear the offer again, or 2 to keep your request.",
      keypad:
        'You can use the keypad instead. The hash key opens the keypad menu once the offer is answered. Press 7 to hear the offer again, or 2 to keep your request.',
    },
    stopped: {
      recovery:
        "Sorry, I didn't catch that. Press 7 to hear the offer again, or 2 to keep your request.",
      keypad:
        'You can use the keypad instead. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
    },
    reading: {
      recovery: "Sorry, I didn't catch that.",
      keypad:
        'You can use the keypad instead. The hash key opens the keypad menu once the offer is answered.',
    },
  },
};

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];
const STAGES: readonly WaitingStage[] = ['armed', 'stopped', 'reading'];
const REASONS: readonly RecoveryReason[] = [...INTENT_FAILURES, 'clarificationLimit'];

/** Every confirmation a line can be said while, and none. */
const EVERY_WAITING: readonly (WaitingConfirmation | null)[] = [
  null,
  ...SUBJECTS.flatMap((subject) => STAGES.map((stage) => ({ subject, stage }))),
];

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
const VIEW = fakes.query.view();

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

describe('[T06] the recovery prompt and the line after two questions back', () => {
  it('[T06] with nothing waiting for a key: as before, the keypad menu and help', () => {
    for (const failure of INTENT_FAILURES) {
      expect(recoveryText(failure), failure).toBe(NOTHING_WAITING_RECOVERY);
      expect(recoveryText(failure, null), failure).toBe(NOTHING_WAITING_RECOVERY);
    }
    expect(recoveryText('clarificationLimit')).toBe(NOTHING_WAITING_KEYPAD);
    expect(recoveryText('clarificationLimit', null)).toBe(NOTHING_WAITING_KEYPAD);
  });

  it('[T06] while a request read back waits for its key: worded by the state it is in when said, the same for every reason the model fails for', () => {
    for (const stage of STAGES) {
      const lines = WHILE_WAITING.draft[stage];
      for (const failure of INTENT_FAILURES) {
        expect(recoveryText(failure, { subject: 'draft', stage }), `${stage}, ${failure}`).toBe(
          lines.recovery,
        );
      }
      expect(recoveryText('clarificationLimit', { subject: 'draft', stage }), stage).toBe(
        lines.keypad,
      );
    }
  });

  it('[T06] while the offer to withdraw waits for its key: worded by the state it is in when said, the same for every reason the model fails for', () => {
    for (const stage of STAGES) {
      const lines = WHILE_WAITING.withdrawal[stage];
      for (const failure of INTENT_FAILURES) {
        expect(
          recoveryText(failure, { subject: 'withdrawal', stage }),
          `${stage}, ${failure}`,
        ).toBe(lines.recovery);
      }
      expect(recoveryText('clarificationLimit', { subject: 'withdrawal', stage }), stage).toBe(
        lines.keypad,
      );
    }
  });

  it('[T06] while a confirmation waits, neither line offers 1 or 0 or says "Press the hash key", and the hash key opens the menu at once only after the replays stopped', () => {
    for (const subject of SUBJECTS) {
      for (const stage of STAGES) {
        for (const reason of REASONS) {
          const line = recoveryText(reason, { subject, stage });
          const what = `${subject}, ${stage}, ${reason}`;
          expect(line, what).not.toMatch(/\b[01]\b/);
          expect(line, what).not.toContain('Press the hash key');
          expect(line.includes('or the hash key for the keypad menu'), what).toBe(
            stage === 'stopped' && reason === 'clarificationLimit',
          );
          expect(line.includes('opens the keypad menu once'), what).toBe(
            stage !== 'stopped' && reason === 'clarificationLimit',
          );
        }
      }
    }
  });
});

describe('[T06] the words for a resolution the resolver words itself', () => {
  it('[T06] the recovery prompt is worded by the confirmation waiting as it is said, or by none', () => {
    for (const waiting of EVERY_WAITING) {
      for (const reason of REASONS) {
        expect(resolutionText(VIEW, { kind: 'recover', reason }, waiting)).toBe(
          recoveryText(reason, waiting),
        );
      }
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
      for (const waiting of EVERY_WAITING) {
        expect(resolutionText(VIEW, { kind: 'clarify', question }, waiting)).toBe(words);
      }
    }
    expect(clarifyText({ kind: 'howManyRemain', item: coffee })).toBe('How many should remain?');
  });
});
