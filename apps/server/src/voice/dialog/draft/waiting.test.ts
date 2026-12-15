import { CallHandleSchema, DraftIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import type { Confirmation, ConfirmationId, UtteranceId } from '../../session/index.js';
import { keyResultText } from './spoken.js';
import {
  replaysStopped,
  waitingReminder,
  waitingStage,
  type WaitingStage,
  type WaitingSubject,
} from './waiting.js';

/*
 * A confirmation still waiting for its key, as the call's lines speak of it (docs/TRD.md, section
 * 9.4; docs/EDGE_CASES.md, EC-CONS-25): the state it is in when a line is sent, the words that say
 * what still waits with the keys that act on it then, and the line for a 1 the call did not count
 * because the caller had just spoken. Every expectation is the exact sentence the caller hears.
 */

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

const COFFEE = itemOf('COF-I');
const TEA = itemOf('TEA');

/** The first two sentences of the line for a held 1. */
const JUST_SPOKEN = 'That 1 did not count, because you had just spoken. Nothing was sent.';

const DRAFT_ARMED =
  'Your request for instant coffee is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.';
const OFFER_ARMED =
  'The offer to withdraw your request for instant coffee is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.';
const DRAFT_STOPPED =
  'Your request for instant coffee is still waiting. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const OFFER_STOPPED =
  'The offer to withdraw your request for instant coffee is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];
const STAGES: readonly WaitingStage[] = ['armed', 'stopped', 'reading'];

const READING = 'reading-1' as UtteranceId;

/** A pending confirmation of a draft, its first reading in flight, changed as the test says. */
function pending(change: Partial<Confirmation> = {}): Confirmation {
  return {
    id: 'confirmation-1' as ConfirmationId,
    call: CallHandleSchema.parse('waiting-call'),
    subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-1') },
    targetVersion: VersionSchema.parse(1),
    state: 'reading',
    utteranceId: READING,
    interruptions: 0,
    expiresAt: 2_000_000,
    ...change,
  };
}

describe('[T06] the state of a waiting confirmation, as a line about it is worded', () => {
  it('[T06] armed once its reading was heard to the end, also when a 7 had it read again after the replays had stopped', () => {
    for (const confirmation of [
      pending({ state: 'armed' }),
      pending({ state: 'armed', interruptions: 3 }),
    ]) {
      expect(waitingStage(confirmation), 'the state').toBe('armed');
    }
  });

  it('[T06] stopped, from the snapshot alone, after three interrupted readbacks with no reading in flight, also after more', () => {
    // The snapshot does not say whether the last reading was not read because the bill could not
    // be checked: the draft dialog decides that case where it words a confirmation.
    for (const interruptions of [3, 4]) {
      const confirmation = pending({ utteranceId: null, interruptions });
      expect(replaysStopped(confirmation), 'the replays have stopped').toBe(true);
      expect(waitingStage(confirmation), 'the state').toBe('stopped');
    }
  });

  it('[T06] reading otherwise: a reading queued or playing, a replay on its way, a withheld reading before the replays stopped, and the reading a 7 asked for after they stopped', () => {
    for (const confirmation of [
      pending(),
      pending({ utteranceId: null, interruptions: 1 }),
      pending({ utteranceId: null, interruptions: 2 }),
      pending({ utteranceId: null }),
      pending({ interruptions: 3 }),
    ]) {
      expect(replaysStopped(confirmation), 'the replays have stopped').toBe(false);
      expect(waitingStage(confirmation), 'the state').toBe('reading');
    }
  });
});

describe('[T06] what still waits, and the keys that act on it then', () => {
  it('[T06] armed: the request named, with 1, 2 and 7', () => {
    expect(waitingReminder('draft', COFFEE, 'armed')).toBe(DRAFT_ARMED);
    expect(waitingReminder('withdrawal', COFFEE, 'armed')).toBe(OFFER_ARMED);
  });

  it('[T06] after the replays stopped: the request named, with 7, 2 and the hash key, and never 1', () => {
    expect(waitingReminder('draft', COFFEE, 'stopped')).toBe(DRAFT_STOPPED);
    expect(waitingReminder('withdrawal', COFFEE, 'stopped')).toBe(OFFER_STOPPED);
  });

  it('[T06] while it is being read: nothing, since a reading follows and gives the keys', () => {
    for (const subject of SUBJECTS) {
      expect(waitingReminder(subject, COFFEE, 'reading'), subject).toBeNull();
      expect(waitingReminder(subject, null, 'reading'), subject).toBeNull();
    }
  });

  it("[T06] the item named as the catalog speaks it, trimmed; with no name, or one that cannot be read, only 'your request'", () => {
    expect(waitingReminder('draft', TEA, 'armed')).toBe(
      'Your request for tea is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.',
    );
    expect(waitingReminder('withdrawal', { ...TEA, spokenName: '  tea  ' }, 'stopped')).toBe(
      'The offer to withdraw your request for tea is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
    );
    const unreadable: SpokenItem = {
      ...COFFEE,
      get spokenName(): string {
        throw new Error('This name cannot be read.');
      },
    };
    for (const item of [null, { ...COFFEE, spokenName: '   ' }, unreadable]) {
      expect(waitingReminder('draft', item, 'armed')).toBe(
        'Your request is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.',
      );
      expect(waitingReminder('withdrawal', item, 'armed')).toBe(
        'The offer to withdraw your request is still waiting. Press 1 to withdraw it, 2 to keep it, or 7 to hear this again.',
      );
      expect(waitingReminder('draft', item, 'stopped')).toBe(
        'Your request is still waiting. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
      );
      expect(waitingReminder('withdrawal', item, 'stopped')).toBe(
        'The offer to withdraw your request is still waiting. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
      );
    }
  });
});

describe('[T06] the line for a 1 held because the caller had just spoken', () => {
  it('[T06] says the 1 did not count and nothing was sent, then what still waits as the confirmation stands when the line is sent', () => {
    expect(keyResultText('held', 'draft', { item: COFFEE, stage: 'armed' })).toBe(
      `${JUST_SPOKEN} ${DRAFT_ARMED}`,
    );
    expect(keyResultText('held', 'withdrawal', { item: COFFEE, stage: 'armed' })).toBe(
      `${JUST_SPOKEN} ${OFFER_ARMED}`,
    );
    expect(keyResultText('held', 'draft', { item: COFFEE, stage: 'stopped' })).toBe(
      `${JUST_SPOKEN} ${DRAFT_STOPPED}`,
    );
    expect(keyResultText('held', 'withdrawal', { item: COFFEE, stage: 'stopped' })).toBe(
      `${JUST_SPOKEN} ${OFFER_STOPPED}`,
    );
  });

  it('[T06] names no request and no key while the request is being read again, or when the confirmation it was pressed for no longer waits', () => {
    for (const subject of SUBJECTS) {
      expect(keyResultText('held', subject, { item: COFFEE, stage: 'reading' }), subject).toBe(
        JUST_SPOKEN,
      );
      expect(keyResultText('held', subject, null), subject).toBe(JUST_SPOKEN);
      expect(keyResultText('held', subject), subject).toBe(JUST_SPOKEN);
    }
  });

  it('[T06] never says that a request was sent or withdrawn, whatever still waits and in every state', () => {
    for (const subject of SUBJECTS) {
      for (const stage of STAGES) {
        for (const item of [COFFEE, TEA, null]) {
          const line = keyResultText('held', subject, { item, stage });
          const what = `${subject}, ${stage}, ${item === null ? 'no name' : item.spokenName}`;
          expect(line.replaceAll('Nothing was sent.', ''), what).not.toMatch(/\bsent\b/iu);
          expect(line, what).not.toMatch(/\bwithdrawn\b/iu);
        }
      }
    }
  });

  it('[T06] offers 1 only while armed, the hash key only once the replays have stopped, and never 0', () => {
    for (const subject of SUBJECTS) {
      for (const stage of STAGES) {
        for (const item of [COFFEE, null]) {
          const line = keyResultText('held', subject, { item, stage });
          const what = `${subject}, ${stage}, ${item === null ? 'no name' : 'named'}`;
          expect(line.startsWith(JUST_SPOKEN), what).toBe(true);
          expect(line.slice(JUST_SPOKEN.length).includes('Press 1'), what).toBe(stage === 'armed');
          expect(line.includes('hash key'), what).toBe(stage === 'stopped');
          expect(line, what).not.toMatch(/\b0\b/);
        }
      }
    }
  });
});
