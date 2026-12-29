import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { BasketView, SpokenItem } from '../../../services/facade.js';
import type { Waiting, WaitingStage, WaitingSubject } from '../draft/waiting.js';
import { RESOLVE_REFUSALS, type ResolveRefusal } from '../types.js';
import { refusalText, resolutionText } from './spoken.js';

/*
 * The words of a refusal while a confirmation waits for its answer (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F05): the refusal alone, in every state of the confirmation, since its question
 * is read again right after the answer. So no refusal says that something waits, and none names a
 * key: the line that the call cannot help is said without "Press 0 for help." then. With nothing
 * waiting, every refusal is said as before. Every expectation is the exact sentence.
 */

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
const VIEW = fakes.query.view();
const NO_FACTS: BasketView = { available: false, reason: 'stale' };

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

const COFFEE = itemOf('COF-I');

/** The refusal of each reason as it is said with nothing waiting, with instant coffee named. */
const ALONE: Readonly<Record<ResolveRefusal, string>> = {
  unsupported: "I can't help with that. Press 0 for help.",
  oneThingAtATime: 'Please ask for one thing at a time.',
  notOnBill: 'Nothing was sent.',
  quantityOutOfRange: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
  noChange: 'Nothing was sent. The bill shows two packets of instant coffee.',
  unavailable: 'I cannot check the bill right now.',
};

/** The same, while a confirmation waits: only the line that the call cannot help is shorter. */
const WHILE_WAITING: Readonly<Record<ResolveRefusal, string>> = {
  ...ALONE,
  unsupported: "I can't help with that.",
};

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];
const STAGES: readonly WaitingStage[] = ['armed', 'stopped', 'reading'];

/** Every confirmation that can wait as a refusal is said. */
const EVERY_WAITING: readonly Waiting[] = SUBJECTS.flatMap((subject) =>
  STAGES.map((stage) => ({ subject, stage })),
);

describe('[T06] a refusal while a confirmation waits for its answer is the refusal alone', () => {
  it('[T06] every reason, in every state of a request read back or of the offer to withdraw: exactly its own words', () => {
    for (const reason of RESOLVE_REFUSALS) {
      for (const waiting of EVERY_WAITING) {
        const what = `${reason}, ${waiting.subject}, ${waiting.stage}`;
        expect(refusalText(VIEW, reason, COFFEE, waiting), what).toBe(WHILE_WAITING[reason]);
      }
    }
  });

  it('[T06] the line that the call cannot help is said alone in every state of a request read back or of the offer to withdraw, with the bill or without: its question is read again right after it', () => {
    for (const waiting of EVERY_WAITING) {
      for (const view of [VIEW, NO_FACTS]) {
        expect(
          refusalText(view, 'unsupported', null, waiting),
          `${waiting.subject}, ${waiting.stage}`,
        ).toBe("I can't help with that.");
      }
    }
  });

  it('[T06] for example, a quantity out of range while a request is armed, and two tasks at once after the replays of the offer stopped', () => {
    expect(
      refusalText(VIEW, 'quantityOutOfRange', null, { subject: 'draft', stage: 'armed' }),
    ).toBe('A quantity must be from zero to ninety-nine. Nothing was sent.');
    expect(
      refusalText(VIEW, 'oneThingAtATime', null, { subject: 'withdrawal', stage: 'stopped' }),
    ).toBe('Please ask for one thing at a time.');
  });

  it('[T06] with nothing waiting: each refusal as before, the line that the call cannot help with 0 for help', () => {
    for (const reason of RESOLVE_REFUSALS) {
      expect(refusalText(VIEW, reason, COFFEE), reason).toBe(ALONE[reason]);
      expect(refusalText(VIEW, reason, COFFEE, null), reason).toBe(ALONE[reason]);
    }
  });

  it('[T06] every refusal but the line that the call cannot help is worded the same whether a confirmation waits or not, with the bill or without', () => {
    for (const reason of RESOLVE_REFUSALS.filter((each) => each !== 'unsupported')) {
      for (const view of [VIEW, NO_FACTS]) {
        for (const waiting of EVERY_WAITING) {
          expect(refusalText(view, reason, COFFEE, waiting), reason).toBe(
            refusalText(view, reason, COFFEE),
          );
        }
      }
    }
  });

  it('[T06] while a confirmation waits, no refusal says that it does or names a key, in any state', () => {
    for (const reason of RESOLVE_REFUSALS) {
      for (const view of [VIEW, NO_FACTS]) {
        for (const waiting of EVERY_WAITING) {
          const words = refusalText(view, reason, COFFEE, waiting);
          const what = `${reason}, ${waiting.subject}, ${waiting.stage}`;
          expect(words, what).not.toMatch(/\d|\bpress\b|\bkey\b|\bstar\b/iu);
          expect(words, what).not.toMatch(/\bwaiting\b|\byour request\b|\boffer\b/iu);
        }
      }
    }
  });
});

describe('[T06] the words of a resolution the resolver words itself, while a confirmation waits', () => {
  it('[T06] a refusal names no key while one waits; a question back is worded the same', () => {
    const armed: Waiting = { subject: 'draft', stage: 'armed' };
    expect(
      resolutionText(VIEW, { kind: 'refuse', reason: 'oneThingAtATime', item: null }, armed),
    ).toBe('Please ask for one thing at a time.');
    expect(resolutionText(VIEW, { kind: 'refuse', reason: 'unsupported', item: null }, armed)).toBe(
      "I can't help with that.",
    );
    expect(resolutionText(VIEW, { kind: 'refuse', reason: 'unsupported', item: null })).toBe(
      "I can't help with that. Press 0 for help.",
    );
    expect(
      resolutionText(
        VIEW,
        { kind: 'clarify', question: { kind: 'howManyRemain', item: COFFEE } },
        armed,
      ),
    ).toBe('How many should remain?');
  });
});
