import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { DRAFT_REFUSALS, type DraftRefusal, type SpokenItem } from '../../../services/facade.js';
import type { WaitingConfirmation } from '../resolve/spoken.js';
import { draftRefusalText } from './spoken.js';
import type { WaitingStage, WaitingSubject } from './waiting.js';

/*
 * The words of the draft dialog's refusal of a new change while a confirmation waits for its key
 * (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05). After not on the bill, a quantity out of range,
 * no change, the bill that cannot be checked, and a request already open, the same text goes on
 * with what is still waiting and the keys that act on it in the state it is in: 1, 2 and 7 while
 * armed; 7, 2 and the hash key once the replays have stopped; nothing more while it is being read.
 * "A request is already open. Press 6 for its status." keeps both its sentences. After the
 * checkout closed, a call with no checkout, and any reason with no words of its own, nothing more
 * is said in any state: the request still waiting could not be sent then either. With nothing
 * waiting, every refusal is said as before. Every expectation is the exact sentence.
 */

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
const VIEW = fakes.query.view();

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

const COFFEE = itemOf('COF-I');
const BREAD = itemOf('BRD');

/** Each refusal as it is said with nothing waiting, about instant coffee. */
const ALONE: Readonly<Record<DraftRefusal, string>> = {
  notLinked: 'This call is not connected to a checkout. Nothing was sent.',
  unavailable: 'I cannot check the bill right now.',
  requestOpen: 'A request is already open. Press 6 for its status.',
  basketClosed: 'The checkout is closed. Nothing was sent.',
  notOnBill: 'Nothing was sent.',
  quantityOutOfRange: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
  noChange: 'Nothing was sent. The bill shows two packets of instant coffee.',
};

const FOLLOWED: readonly DraftRefusal[] = [
  'notOnBill',
  'quantityOutOfRange',
  'noChange',
  'unavailable',
  'requestOpen',
];
const NEVER_FOLLOWED: readonly DraftRefusal[] = ['notLinked', 'basketClosed'];

const REMINDERS: Readonly<Record<WaitingSubject, Readonly<Record<'armed' | 'stopped', string>>>> = {
  draft: {
    armed:
      'Your request for bread is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.',
    stopped:
      'Your request for bread is still waiting. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  },
  withdrawal: {
    armed:
      'The offer to withdraw your request for bread is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.',
    stopped:
      'The offer to withdraw your request for bread is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
  },
};

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];
const STAGES: readonly WaitingStage[] = ['armed', 'stopped', 'reading'];

function waiting(subject: WaitingSubject, stage: WaitingStage): WaitingConfirmation {
  return { subject, item: BREAD, stage };
}

describe('[T06] the draft dialog refuses a new change while a confirmation waits for its key', () => {
  it('[T06] every reason is named here: five are followed by what is still waiting, two never are', () => {
    expect([...FOLLOWED, ...NEVER_FOLLOWED].sort()).toEqual([...DRAFT_REFUSALS].sort());
  });

  it('[T06] armed or stopped: not on the bill, out of range, no change, the bill that cannot be checked and a request already open, each then what is still waiting with the keys of that state', () => {
    for (const reason of FOLLOWED) {
      for (const subject of SUBJECTS) {
        for (const stage of ['armed', 'stopped'] as const) {
          expect(draftRefusalText(VIEW, reason, COFFEE, waiting(subject, stage)), reason).toBe(
            `${ALONE[reason]} ${REMINDERS[subject][stage]}`,
          );
        }
      }
    }
  });

  it('[T06] a request already open while the offer to withdraw it is armed: both sentences of the line, then the offer still waiting', () => {
    expect(draftRefusalText(VIEW, 'requestOpen', null, waiting('withdrawal', 'armed'))).toBe(
      'A request is already open. Press 6 for its status. The offer to withdraw your request for bread is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.',
    );
    expect(draftRefusalText(VIEW, 'requestOpen', null, waiting('withdrawal', 'stopped'))).toBe(
      'A request is already open. Press 6 for its status. The offer to withdraw your request for bread is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
    );
  });

  it('[T06] while it is being read: each refusal alone', () => {
    for (const reason of DRAFT_REFUSALS) {
      for (const subject of SUBJECTS) {
        expect(draftRefusalText(VIEW, reason, COFFEE, waiting(subject, 'reading')), reason).toBe(
          ALONE[reason],
        );
      }
    }
  });

  it('[T06] the checkout closed, or a call with no checkout: the refusal alone in every state, as the request still waiting could not be sent either', () => {
    for (const reason of NEVER_FOLLOWED) {
      for (const subject of SUBJECTS) {
        for (const stage of STAGES) {
          expect(draftRefusalText(VIEW, reason, COFFEE, waiting(subject, stage)), reason).toBe(
            ALONE[reason],
          );
        }
      }
    }
  });

  it('[T06] a reason with no words of its own: "Nothing was sent." alone, in every state', () => {
    const unnamed = 'notADraftRefusal' as unknown as DraftRefusal;
    for (const subject of SUBJECTS) {
      for (const stage of STAGES) {
        expect(draftRefusalText(VIEW, unnamed, COFFEE, waiting(subject, stage))).toBe(
          'Nothing was sent.',
        );
      }
    }
  });

  it('[T06] with nothing waiting: each refusal as before', () => {
    for (const reason of DRAFT_REFUSALS) {
      expect(draftRefusalText(VIEW, reason, COFFEE), reason).toBe(ALONE[reason]);
      expect(draftRefusalText(VIEW, reason, COFFEE, null), reason).toBe(ALONE[reason]);
    }
  });
});
