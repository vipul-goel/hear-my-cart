import { CallHandleSchema, DraftIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import type { Confirmation, ConfirmationId, UtteranceId } from '../../session/index.js';
import { KEY_LINES, keyResultText } from './spoken.js';
import {
  replaysStopped,
  requestFor,
  stoppedKeys,
  waitingStage,
  type WaitingSubject,
} from './waiting.js';

/*
 * A confirmation still waiting for its answer, as the call's lines speak of it (docs/TRD.md, section
 * 9.4; docs/EDGE_CASES.md, EC-CONS-25): the state it is in when a line is sent, the keys that a line
 * names for it, and the name of its request. Only the line for a key once the replays have stopped
 * names keys here: in every other state the question is read again instead. A 1 that came while the
 * caller's words were open has no line here either: the consent gate says that nothing was sent, and
 * asks again. Every expectation is the exact sentence the caller hears.
 */

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

const COFFEE = itemOf('COF-I');
const TEA = itemOf('TEA');

const DRAFT_STOPPED =
  'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const DRAFT_STOPPED_UNCHECKED =
  'Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.';
const OFFER_STOPPED =
  'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];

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

describe('[T06] the keys that a line names for a waiting confirmation', () => {
  it('[T06] after the replays stopped: 7, 2 and the hash key, and never 1', () => {
    expect(stoppedKeys('draft')).toBe(DRAFT_STOPPED);
    expect(stoppedKeys('withdrawal')).toBe(OFFER_STOPPED);
  });

  it('[T06] while the bill cannot be checked, 7 is named for a draft by what it does then; the keys of an offer are the same', () => {
    expect(stoppedKeys('draft', false)).toBe(DRAFT_STOPPED_UNCHECKED);
    expect(stoppedKeys('withdrawal', false)).toBe(OFFER_STOPPED);
  });

  it('[T06] the line for a key after the replays stopped says that it did not count and that nothing was sent, and then those keys', () => {
    for (const subject of SUBJECTS) {
      for (const canCheckBill of [true, false]) {
        expect(keyResultText('stopped', subject, canCheckBill), subject).toBe(
          `That key did not count. Nothing was sent. ${stoppedKeys(subject, canCheckBill)}`,
        );
      }
    }
  });

  it('[T06] no other line about a key names one, or the request that waits', () => {
    for (const line of KEY_LINES.filter((each) => each !== 'stopped')) {
      for (const subject of SUBJECTS) {
        for (const canCheckBill of [true, false]) {
          const words = keyResultText(line, subject, canCheckBill);
          expect(words, line).toMatch(/did not count\. Nothing was sent\.$/u);
          expect(words, line).not.toMatch(/\d|hash key|\bpress\b|your request|offer/iu);
        }
      }
    }
  });

  it('[T06] none offers a 1 or a 0, says that something is still waiting, or says that a request was sent or withdrawn', () => {
    for (const line of KEY_LINES) {
      for (const subject of SUBJECTS) {
        for (const canCheckBill of [true, false]) {
          const words = keyResultText(line, subject, canCheckBill);
          const what = `${line}, ${subject}`;
          expect(words, what).not.toMatch(/\b[01]\b/u);
          expect(words, what).not.toMatch(/still waiting|just spoken/iu);
          expect(words.replaceAll('Nothing was sent.', ''), what).not.toMatch(/\bsent\b/iu);
          expect(words, what).not.toMatch(/\bwithdrawn\b/iu);
        }
      }
    }
  });

  it('[T06] a 1 that came while words were open has no line among them: the consent gate says so and asks again', () => {
    expect(KEY_LINES).toEqual(['early', 'interrupted', 'lost', 'stopped']);
  });
});

describe('[T06] the request that waits, by the item it is about', () => {
  it('[T06] the item named as the catalog speaks it, trimmed', () => {
    expect(requestFor(TEA)).toBe('request for tea');
    expect(requestFor({ ...TEA, spokenName: '  tea  ' })).toBe('request for tea');
  });

  it("[T06] with no item, no name, or one that cannot be read, only 'request'", () => {
    const unreadable: SpokenItem = {
      ...COFFEE,
      get spokenName(): string {
        throw new Error('This name cannot be read.');
      },
    };
    for (const item of [null, { ...COFFEE, spokenName: '   ' }, unreadable]) {
      expect(requestFor(item)).toBe('request');
    }
  });
});
