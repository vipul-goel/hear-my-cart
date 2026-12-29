import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import { KEY_LINES, keyResultText } from './spoken.js';
import {
  requestFor,
  stoppedChoices,
  stoppedKeys,
  waitingChoices,
  waitingKeys,
  type WaitingSubject,
} from './waiting.js';

/*
 * A confirmation still waiting for its answer, as the call's lines speak of it (docs/TRD.md, section
 * 9.4; docs/EDGE_CASES.md, EC-CONS-25): what a line names for it once the replays have stopped, or
 * once the call has said that it still cannot tell whether the question was heard, and the name of
 * its request. Only the lines said there name keys here: in every other state the question is read
 * again instead. A 1 that came while the caller's words were open has no line here either: the
 * consent gate says that nothing was sent, and asks again. Every expectation is the exact sentence
 * the caller hears.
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

const DRAFT_CHOICES =
  'Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.';
const DRAFT_CHOICES_UNCHECKED =
  'Say repeat or press 7 to try again, say no or press 2 to cancel it, or press the hash key for the keypad menu.';
const OFFER_CHOICES =
  'Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.';

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];

describe('[T12] what the line that stops the replays offers while speech is on', () => {
  it('[T12] for a request: a repeat or 7, a no or 2, and the hash key, each with what to say before the key', () => {
    expect(stoppedChoices('draft')).toBe(DRAFT_CHOICES);
    expect(stoppedChoices('draft', true)).toBe(DRAFT_CHOICES);
  });

  it('[T12] while the bill cannot be checked, a repeat or 7 is named for a draft by what it does then; the choices of an offer are the same', () => {
    expect(stoppedChoices('draft', false)).toBe(DRAFT_CHOICES_UNCHECKED);
    for (const canCheckBill of [true, false]) {
      expect(stoppedChoices('withdrawal', canCheckBill)).toBe(OFFER_CHOICES);
    }
  });

  it('[T12] each names the same keys as the words for the keys alone, never 1 or 0, and a yes is not among what to say', () => {
    for (const subject of SUBJECTS) {
      for (const canCheckBill of [true, false]) {
        const choices = stoppedChoices(subject, canCheckBill);
        const keys = stoppedKeys(subject, canCheckBill);
        expect(choices.match(/\d|hash key/gu), subject).toEqual(keys.match(/\d|hash key/gu));
        expect(choices, subject).not.toMatch(/\b[01]\b|\byes\b/iu);
        expect(keys, subject).not.toMatch(/\bsay\b/iu);
      }
    }
  });
});

describe('[T06][T12] what a line offers once the call has said that it still cannot tell whether the question was heard', () => {
  it('[T06][T12] while speech is on: a repeat or 7, and a no or 2, each with what to say before the key', () => {
    expect(waitingChoices('draft')).toBe(
      'Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
    );
    expect(waitingChoices('draft', false)).toBe(
      'Say repeat or press 7 to try again, or say no or press 2 to cancel it.',
    );
    for (const canCheckBill of [true, false]) {
      expect(waitingChoices('withdrawal', canCheckBill)).toBe(
        'Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.',
      );
    }
  });

  it('[T06][T12] while speech is paused: 7 and 2 alone', () => {
    expect(waitingKeys('draft')).toBe('Press 7 to hear the request again, or 2 to cancel it.');
    expect(waitingKeys('draft', false)).toBe('Press 7 to try again, or 2 to cancel it.');
    for (const canCheckBill of [true, false]) {
      expect(waitingKeys('withdrawal', canCheckBill)).toBe(
        'Press 7 to hear the offer again, or 2 to keep your request.',
      );
    }
  });

  it('[T06][T12] neither offers a yes, a 1, or the hash key, which does nothing there', () => {
    for (const subject of SUBJECTS) {
      for (const canCheckBill of [true, false]) {
        for (const words of [
          waitingChoices(subject, canCheckBill),
          waitingKeys(subject, canCheckBill),
        ]) {
          expect(words.match(/\d/gu), subject).toEqual(['7', '2']);
          expect(words, subject).not.toMatch(/\byes\b|hash key|\bstar\b/iu);
        }
      }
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

  /** What every line about a key says came of it. */
  const CAME_OF_IT = {
    draft: 'Nothing was sent.',
    withdrawal: 'Your request was not withdrawn.',
  } as const;

  it('[T06] the line for a key after the replays stopped says that it did not count and that nothing was sent, or of an offer that the request was not withdrawn, and then those keys', () => {
    for (const subject of SUBJECTS) {
      for (const canCheckBill of [true, false]) {
        expect(keyResultText('stopped', subject, canCheckBill), subject).toBe(
          `That key did not count. ${CAME_OF_IT[subject]} ${stoppedKeys(subject, canCheckBill)}`,
        );
      }
    }
  });

  it('[T06] no other line about a key names one, or the request that waits', () => {
    for (const line of KEY_LINES.filter((each) => each !== 'stopped')) {
      for (const subject of SUBJECTS) {
        for (const canCheckBill of [true, false]) {
          const words = keyResultText(line, subject, canCheckBill);
          const end = `did not count. ${CAME_OF_IT[subject]}`;
          expect(words.endsWith(end), `${line}, ${subject}: ${words}`).toBe(true);
          expect(words.slice(0, -end.length), line).not.toMatch(
            /\d|hash key|\bpress\b|your request|offer/iu,
          );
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
          // Only that nothing was sent, or that the request was not withdrawn, each of its own kind.
          expect(words.replaceAll(CAME_OF_IT[subject], ''), what).not.toMatch(
            /\bsent\b|\bwithdrawn\b/iu,
          );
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
