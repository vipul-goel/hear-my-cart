import { REQUEST_REFUSALS } from '@hear-my-cart/domain/requests';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { DRAFT_REFUSALS, type SpokenItem, type SubmitRefusal } from '../../../services/facade.js';
import { CONFIRMATION_END_REASONS } from '../../session/index.js';
import {
  KEY_LINES,
  NOTHING_SENT,
  OFFER_FAILED,
  READBACK_FAILED,
  draftEndedText,
  draftRefusalText,
  keyResultText,
  namedCancelText,
  readbackWithheld,
  submitRefusalText,
  unreadKeyText,
  withdrawRefusalText,
  withdrawalEndedText,
} from './spoken.js';

/*
 * The draft dialog's own words, checked line by line against the rules they keep.
 */

const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000) });
const coffeeLine = fakes.register.line('COF-I');
if (coffeeLine === null) throw new Error('expected coffee on the bill');
const COFFEE: SpokenItem = coffeeLine.item;
const VIEW = fakes.query.view();

const SEND_REFUSALS: readonly (SubmitRefusal | null)[] = [
  ...REQUEST_REFUSALS,
  'notConsented',
  'notLinked',
  'unknownBasket',
  'lineNotFound',
  null,
];

/** Every line the dialog can say, for every reason it can be given. */
function everyLine(): string[] {
  const lines = [READBACK_FAILED, OFFER_FAILED, namedCancelText(COFFEE), namedCancelText(null)];
  for (const reason of DRAFT_REFUSALS) lines.push(draftRefusalText(VIEW, reason, COFFEE));
  for (const reason of SEND_REFUSALS) {
    lines.push(submitRefusalText(reason, COFFEE), withdrawRefusalText(reason));
  }
  for (const reason of CONFIRMATION_END_REASONS) {
    for (const words of [
      draftEndedText(reason, COFFEE),
      withdrawalEndedText(reason, true),
      withdrawalEndedText(reason, false),
    ]) {
      if (words !== null) lines.push(words);
    }
  }
  for (const line of KEY_LINES) {
    lines.push(keyResultText(line, 'draft'), keyResultText(line, 'withdrawal'));
  }
  for (const canCheckBill of [true, false]) {
    lines.push(unreadKeyText(canCheckBill, false), unreadKeyText(canCheckBill, true));
  }
  for (const paused of [true, false]) {
    lines.push(readbackWithheld(paused, false), readbackWithheld(paused, true));
  }
  return lines;
}

describe('[T06] the words of the draft dialog', () => {
  it('[T06] every line for a confirmation that ended without consent says "Nothing was sent."', () => {
    for (const reason of CONFIRMATION_END_REASONS) {
      const draft = draftEndedText(reason, COFFEE);
      if (draft !== null) expect(draft).toContain(NOTHING_SENT);
      for (const stillOpen of [true, false]) {
        const withdrawal = withdrawalEndedText(reason, stillOpen);
        if (withdrawal === null) continue;
        expect(withdrawal).toContain(NOTHING_SENT);
        expect(withdrawal).toContain('not withdrawn');
      }
    }
  });

  it('[T06] leaves unsaid a pause of a draft, a replacement, and the end of the call or the lane', () => {
    for (const reason of ['paused', 'replaced', 'callEnded', 'laneReset'] as const) {
      expect(draftEndedText(reason, COFFEE)).toBeNull();
    }
    for (const reason of ['replaced', 'callEnded', 'laneReset'] as const) {
      expect(withdrawalEndedText(reason, true)).toBeNull();
    }
    expect(withdrawalEndedText('paused', true)).toBe(
      'Nothing was sent. Your request was not withdrawn.',
    );
  });

  it('[T06] a 2 over the withdraw offer says the request is kept, and still open when it is', () => {
    expect(withdrawalEndedText('cancelled', true)).toBe(
      'Nothing was sent. Your request was not withdrawn and is still open.',
    );
    expect(withdrawalEndedText('cancelled', false)).toBe(
      'Nothing was sent. Your request was not withdrawn. Press 6 for its status.',
    );
    // While the request is still open no reason names 9: the simulated cashier reviews by itself.
    for (const reason of CONFIRMATION_END_REASONS) {
      expect(withdrawalEndedText(reason, true) ?? '').not.toMatch(/Press 9|simulated/);
    }
  });

  it('[T06] a no that may have been meant for another question names the request that is gone, when its item has a name', () => {
    expect(namedCancelText(COFFEE)).toBe(
      'Your request for instant coffee was cancelled. Nothing was sent.',
    );
    for (const item of [null, { ...COFFEE, spokenName: '' }, { ...COFFEE, spokenName: '  ' }]) {
      expect(namedCancelText(item)).toBe('Your request was cancelled. Nothing was sent.');
    }
  });

  it('[T06] a changed target is said with the item and the offer of a new readback', () => {
    expect(draftEndedText('targetChanged', COFFEE)).toBe(
      'Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.',
    );
    expect(draftEndedText('targetChanged', { ...COFFEE, spokenName: '' })).toBe(
      'The item changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.',
    );
  });

  it('[T06] every line about a key that did not count says so, and "Nothing was sent."', () => {
    for (const line of KEY_LINES) {
      for (const subject of ['draft', 'withdrawal'] as const) {
        const words = keyResultText(line, subject);
        expect(words).toContain('did not count');
        expect(words).toContain(NOTHING_SENT);
      }
    }
  });

  it('[T06] a key while a request waits unread is told that the bill cannot be checked only while that is so', () => {
    expect(unreadKeyText(true, false)).toBe(
      'That key did not count. Nothing was sent. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
    );
    expect(unreadKeyText(true, true)).toBe(
      'That key did not count. Nothing was sent. Press 7 to hear the request again, or 2 to cancel it.',
    );
    for (const paused of [true, false]) {
      expect(unreadKeyText(false, paused)).toBe(readbackWithheld(paused, true));
    }
  });

  it('[T06] the words in place of a readback have three forms: with no key, with what to say before each key, and with the keys alone while speech is paused, whether the keys are due or not', () => {
    const cannot =
      'I cannot check the bill right now, so I cannot read your request back. Nothing was sent.';
    expect(readbackWithheld(false, false)).toBe(
      `${cannot} Say repeat to try again, or say no to cancel it.`,
    );
    expect(readbackWithheld(false, true)).toBe(
      `${cannot} Say repeat or press 7 to try again, or say no or press 2 to cancel it.`,
    );
    for (const keysDue of [true, false]) {
      expect(readbackWithheld(true, keysDue)).toBe(
        `${cannot} Press 7 to try again, or 2 to cancel it.`,
      );
    }
    expect(readbackWithheld(false, false)).not.toMatch(/\d|\bpress\b|hash key|\bstar\b/iu);
  });

  it('[T06] no line blames the caller for speaking, says that a request is still waiting, or offers a 1', () => {
    for (const line of everyLine()) {
      expect(line).not.toMatch(/just spoken|still waiting/iu);
      expect(line).not.toMatch(/\b1\b/u);
    }
  });

  it('[T06] no line ever says a request was sent or withdrawn', () => {
    for (const line of everyLine()) {
      expect(line.replaceAll(NOTHING_SENT, '')).not.toMatch(/\bsent\b/iu);
      expect(line.replaceAll('not withdrawn', '')).not.toMatch(/\bwithdrawn\b/iu);
      expect(line.trim()).not.toBe('');
    }
  });

  it('[T06] every refused send says that nothing was sent', () => {
    for (const reason of SEND_REFUSALS) {
      expect(submitRefusalText(reason, COFFEE)).toContain(NOTHING_SENT);
      expect(withdrawRefusalText(reason)).toContain('not withdrawn');
    }
  });

  it('[F05] a change while a request is open points to key 6', () => {
    expect(draftRefusalText(VIEW, 'requestOpen', COFFEE)).toBe(
      'A request is already open. Press 6 for its status.',
    );
    expect(submitRefusalText('requestOpen', COFFEE)).toBe(
      'A request is already open. Nothing was sent. Press 6 for its status.',
    );
  });

  it('[F05] the reasons the resolver also gives are said in its words', () => {
    expect(draftRefusalText(VIEW, 'noChange', COFFEE)).toBe(
      'Nothing was sent. The bill shows two packets of instant coffee.',
    );
    expect(draftRefusalText(VIEW, 'quantityOutOfRange', COFFEE)).toBe(
      'A quantity must be from zero to ninety-nine. Nothing was sent.',
    );
    expect(draftRefusalText(VIEW, 'unavailable', COFFEE)).toBe(
      'I cannot check the bill right now.',
    );
    expect(draftRefusalText(VIEW, 'notLinked', COFFEE)).toBe(
      'This call is not connected to a checkout. Nothing was sent.',
    );
    expect(draftRefusalText(VIEW, 'basketClosed', COFFEE)).toBe(
      'The checkout is closed. Nothing was sent.',
    );
  });
});
