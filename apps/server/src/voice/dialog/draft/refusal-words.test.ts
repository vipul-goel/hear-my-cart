import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { DRAFT_REFUSALS, type DraftRefusal, type SpokenItem } from '../../../services/facade.js';
import { draftRefusalText, statusSentence, withoutStatusKey } from './spoken.js';

/*
 * The words of the draft dialog's refusal of a new change (docs/TEST_PLAN.md, T06; docs/FEATURES.md,
 * F05). They do not depend on whether a confirmation waits for its answer: the refusal alone,
 * without a word about a request that waits and without the keys of one, since the question of a
 * confirmation that waits is read again after the answer. "A request is already open. Press 6 for
 * its status." keeps both its sentences as it is worded; the dialog says its last sentence in words
 * that name no key unless speech is paused, and the conversation gives it the key form in answer to a
 * key (`statusSentence`). How the dialog says them while a confirmation waits, in each state of it,
 * is in `waiting-now.test.ts`. Every expectation is the exact sentence.
 */

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
const VIEW = fakes.query.view();

function itemOf(sku: string): SpokenItem {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

const COFFEE = itemOf('COF-I');

/** Each refusal as it is said, about instant coffee. */
const ALONE: Readonly<Record<DraftRefusal, string>> = {
  notLinked: 'This call is not connected to a checkout. Nothing was sent.',
  unavailable: 'I cannot check the bill right now.',
  requestOpen: 'A request is already open. Press 6 for its status.',
  basketClosed: 'The checkout is closed. Nothing was sent.',
  notOnBill: 'Nothing was sent.',
  itemOnBill: 'Nothing was sent.',
  unknownItem: 'Nothing was sent.',
  quantityOutOfRange: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
  noChange: 'Nothing was sent. The bill shows two packets of instant coffee.',
};

describe('[T06] the draft dialog refuses a new change', () => {
  it('[T06] every reason is named here', () => {
    expect(Object.keys(ALONE).sort()).toEqual([...DRAFT_REFUSALS].sort());
  });

  it('[T06] each refusal alone: no word about a request that waits, and no key but the 6 for the status of an open request', () => {
    for (const reason of DRAFT_REFUSALS) {
      const words = draftRefusalText(VIEW, reason, COFFEE);
      expect(words, reason).toBe(ALONE[reason]);
      expect(words, reason).not.toMatch(/still waiting|offer|hash key/iu);
      expect(words.match(/\bpress \S+/giu) ?? [], reason).toEqual(
        reason === 'requestOpen' ? ['Press 6'] : [],
      );
    }
  });

  it('[T06] a request already open: both sentences of the line and nothing more, with an item or none', () => {
    for (const item of [COFFEE, null]) {
      expect(draftRefusalText(VIEW, 'requestOpen', item)).toBe(
        'A request is already open. Press 6 for its status.',
      );
    }
  });

  it('[T06] a reason with no words of its own: "Nothing was sent." alone', () => {
    const unnamed = 'notADraftRefusal' as unknown as DraftRefusal;
    expect(draftRefusalText(VIEW, unnamed, COFFEE)).toBe('Nothing was sent.');
  });
});

describe('[F08] the last sentence about the status, in the form asked for', () => {
  const KEY = 'A request is already open. Press 6 for its status.';
  const WORDS = 'A request is already open. You can ask for its status.';
  const NEITHER = 'A request is already open.';

  it('[F08] from either form to the key, to the words and to neither, with the rest of the line as it was', () => {
    for (const line of [KEY, WORDS]) {
      expect(statusSentence(line, 'key'), line).toBe(KEY);
      expect(statusSentence(line, 'words'), line).toBe(WORDS);
      expect(statusSentence(line, 'none'), line).toBe(NEITHER);
      expect(withoutStatusKey(line), line).toBe(NEITHER);
    }
  });

  it('[F08] a line that ends with neither form is given back as it is, also when the sentence stands inside it', () => {
    const lines = [
      NEITHER,
      'Nothing was sent.',
      'Press 6 for its status. Nothing was sent.',
      'You can ask for its status. Nothing was sent.',
      'Press 6 for its status.',
    ];
    for (const line of lines) {
      for (const form of ['key', 'words', 'none'] as const) {
        expect(statusSentence(line, form), `${line} as ${form}`).toBe(line);
      }
    }
  });
});
