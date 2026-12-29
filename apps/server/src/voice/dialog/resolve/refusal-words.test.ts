import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { BasketView, SpokenItem } from '../../../services/facade.js';
import { waitingReminder, type WaitingStage, type WaitingSubject } from '../draft/waiting.js';
import { RESOLVE_REFUSALS, type ResolveRefusal } from '../types.js';
import { refusalText, resolutionText, withReminder, type WaitingConfirmation } from './spoken.js';

/*
 * The words of a refusal while a confirmation waits for its answer (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F05): the refusal, then in the same text what is still waiting and the keys
 * that act on it in the state it is in when the words are said. Armed: 1, 2 and 7. Stopped: 7, 2
 * and the hash key, never 1. Being read: nothing after the refusal. The line that the call cannot
 * help is the one exception: while a confirmation waits, in any state, it is said alone, without
 * "Press 0 for help." and without what still waits, since the question is read again right after
 * it. With nothing waiting, every refusal is said as before. The words after a refusal name the
 * item the request is for and fixed keys, and nothing else: they state no fact of the bill, and the
 * view does not change them. Every expectation is the exact sentence.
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
const TEA = itemOf('TEA');

/** The refusal of each reason as it was said with nothing waiting, with instant coffee named. */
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

/** The refusals that what is still waiting can follow in the same text. */
const FOLLOWED: readonly ResolveRefusal[] = RESOLVE_REFUSALS.filter(
  (reason) => reason !== 'unsupported',
);

const DRAFT_ARMED =
  'Your request for tea is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.';
const DRAFT_STOPPED =
  'Your request for tea is still waiting. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const OFFER_ARMED =
  'The offer to withdraw your request for tea is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';
const OFFER_STOPPED =
  'The offer to withdraw your request for tea is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';

const REMINDERS: Readonly<Record<WaitingSubject, Readonly<Record<'armed' | 'stopped', string>>>> = {
  draft: { armed: DRAFT_ARMED, stopped: DRAFT_STOPPED },
  withdrawal: { armed: OFFER_ARMED, stopped: OFFER_STOPPED },
};

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];
const STAGES: readonly WaitingStage[] = ['armed', 'stopped', 'reading'];

function waiting(subject: WaitingSubject, stage: WaitingStage): WaitingConfirmation {
  return { subject, item: TEA, stage };
}

describe('[T06] a refusal while a confirmation waits for its answer names what is still waiting', () => {
  it('[T06] armed or stopped, for a request read back or the offer to withdraw: each refusal but the line that the call cannot help, then in the same text what is still waiting with the keys of that state', () => {
    expect(FOLLOWED, 'the refusals what still waits can follow').toHaveLength(
      RESOLVE_REFUSALS.length - 1,
    );
    for (const reason of FOLLOWED) {
      for (const subject of SUBJECTS) {
        for (const stage of ['armed', 'stopped'] as const) {
          expect(refusalText(VIEW, reason, COFFEE, waiting(subject, stage)), reason).toBe(
            `${WHILE_WAITING[reason]} ${REMINDERS[subject][stage]}`,
          );
        }
      }
    }
  });

  it('[T06] the line that the call cannot help is said alone in every state of a request read back or of the offer to withdraw: its question is read again right after it', () => {
    for (const subject of SUBJECTS) {
      for (const stage of STAGES) {
        for (const canCheckBill of [true, false]) {
          expect(
            refusalText(VIEW, 'unsupported', null, waiting(subject, stage), canCheckBill),
            `${subject}, ${stage}`,
          ).toBe("I can't help with that.");
        }
      }
    }
  });

  it('[T06] for example, a quantity out of range while the tea removal is armed, and two tasks at once after the replays of the offer stopped', () => {
    expect(refusalText(VIEW, 'quantityOutOfRange', null, waiting('draft', 'armed'))).toBe(
      'A quantity must be from zero to ninety-nine. Nothing was sent. Your request for tea is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.',
    );
    expect(refusalText(VIEW, 'oneThingAtATime', null, waiting('withdrawal', 'stopped'))).toBe(
      'Please ask for one thing at a time. The offer to withdraw your request for tea is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
    );
  });

  it('[T06] while it is being read: the refusal alone, and the line that the call cannot help without 0', () => {
    for (const reason of RESOLVE_REFUSALS) {
      for (const subject of SUBJECTS) {
        expect(refusalText(VIEW, reason, COFFEE, waiting(subject, 'reading')), reason).toBe(
          WHILE_WAITING[reason],
        );
      }
    }
    expect(refusalText(VIEW, 'unsupported', null, waiting('draft', 'reading'))).toBe(
      "I can't help with that.",
    );
  });

  it('[T06] with nothing waiting: each refusal as before, the line that the call cannot help with 0 for help', () => {
    for (const reason of RESOLVE_REFUSALS) {
      expect(refusalText(VIEW, reason, COFFEE), reason).toBe(ALONE[reason]);
      expect(refusalText(VIEW, reason, COFFEE, null), reason).toBe(ALONE[reason]);
    }
  });

  it('[T06] with no item name: "Your request is still waiting." or "The offer to withdraw your request is still waiting.", with the same keys', () => {
    expect(
      refusalText(VIEW, 'oneThingAtATime', null, { subject: 'draft', item: null, stage: 'armed' }),
    ).toBe(
      'Please ask for one thing at a time. Your request is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.',
    );
    expect(
      refusalText(VIEW, 'oneThingAtATime', null, { subject: 'withdrawal', stage: 'armed' }),
    ).toBe(
      'Please ask for one thing at a time. The offer to withdraw your request is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.',
    );
  });

  it('[T06] the words after a refusal that has any are the reminder of the waiting confirmation, whatever the refusal says, and the same whether or not the bill can be checked', () => {
    for (const subject of SUBJECTS) {
      for (const stage of STAGES) {
        const now = waiting(subject, stage);
        const reminder = waitingReminder(subject, TEA, stage);
        expect(withReminder('Any refusal.', now)).toBe(
          reminder === null ? 'Any refusal.' : `Any refusal. ${reminder}`,
        );
        for (const reason of FOLLOWED) {
          const withFacts = refusalText(VIEW, reason, COFFEE, now);
          const withoutFacts = refusalText(NO_FACTS, reason, COFFEE, now);
          if (reminder === null) continue;
          expect(withFacts.endsWith(` ${reminder}`), `${reason}, ${stage}`).toBe(true);
          expect(withoutFacts.endsWith(` ${reminder}`), `${reason}, ${stage}`).toBe(true);
        }
      }
    }
    expect(withReminder('Any refusal.', null)).toBe('Any refusal.');
  });

  it('[T06] the words after a refusal state no fact of the bill: no count, amount or quantity, only the item and the keys', () => {
    for (const subject of SUBJECTS) {
      for (const stage of ['armed', 'stopped'] as const) {
        const words = REMINDERS[subject][stage];
        expect(words, `${subject}, ${stage}`).not.toMatch(
          /\b(?:zero|one|two|three|four|five|six|eight|nine|ten|rupees?|paise|bill|quantity|price|discount)\b/i,
        );
        expect(words.match(/\d/g), `${subject}, ${stage}`).toEqual(
          stage === 'armed' ? ['1', '2', '7'] : ['7', '2'],
        );
      }
    }
  });
});

describe('[T06] the words of a resolution the resolver words itself, while a confirmation waits', () => {
  it('[T06] a refusal is worded by the confirmation waiting as it is said; a question back is not', () => {
    const armed = waiting('draft', 'armed');
    expect(
      resolutionText(VIEW, { kind: 'refuse', reason: 'oneThingAtATime', item: null }, armed),
    ).toBe(`Please ask for one thing at a time. ${DRAFT_ARMED}`);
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
