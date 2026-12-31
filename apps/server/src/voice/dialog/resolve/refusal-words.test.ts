import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { BasketView, SpokenItem } from '../../../services/facade.js';
import { RESOLVE_REFUSALS, type ResolveRefusal } from '../types.js';
import { refusalText, resolutionText, type FailureForm } from './spoken.js';

/*
 * The words of a refusal (docs/TEST_PLAN.md, T06 and T12; docs/FEATURES.md, F05). Only the line
 * that the call cannot help has more than one form: with what to say the first time, with 0 for
 * help from the second failure in a row on, and alone while a confirmation waits for its answer,
 * since its question is read again right after the answer. So no refusal says that something
 * waits, and none names a key then. Every other refusal is worded the same in each form. Every
 * expectation is the exact sentence.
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

/** The refusal of each reason from the second failure in a row on, with instant coffee named. */
const LATER: Readonly<Record<ResolveRefusal, string>> = {
  unsupported: "I can't help with that. Press 0 for help.",
  oneThingAtATime: 'Please ask for one thing at a time.',
  notOnBill: 'Nothing was sent.',
  quantityOutOfRange: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
  noChange: 'Nothing was sent. The bill shows two packets of instant coffee.',
  unavailable: 'I cannot check the bill right now.',
  notAllHeard: 'I could not use all of what you said. Nothing was sent.',
  notARequest: 'I did not take that as a request. Nothing was sent.',
  declined: 'All right. Nothing was sent.',
  noOwnPrice: 'You can ask the cashier to check a price, but not to set one. Nothing was sent.',
};

/** The same at the first failure: the line that the call cannot help says what to say. */
const FIRST: Readonly<Record<ResolveRefusal, string>> = {
  ...LATER,
  unsupported: "I can't help with that. Say help to hear what you can ask.",
};

/** The same, while a confirmation waits: only the line that the call cannot help is shorter. */
const WHILE_WAITING: Readonly<Record<ResolveRefusal, string>> = {
  ...LATER,
  unsupported: "I can't help with that.",
};

const BY_FORM: Readonly<Record<FailureForm, Readonly<Record<ResolveRefusal, string>>>> = {
  first: FIRST,
  later: LATER,
  waiting: WHILE_WAITING,
};
const FORMS: readonly FailureForm[] = ['first', 'later', 'waiting'];

const NAMES_A_KEY = /\d|\bpress\b|\bkey\b|\bstar\b/iu;

describe('[T06] a refusal while a confirmation waits for its answer is the refusal alone', () => {
  it('[T06] every reason, while a request read back or the offer to withdraw waits: exactly its own words', () => {
    for (const reason of RESOLVE_REFUSALS) {
      expect(refusalText(VIEW, reason, COFFEE, 'waiting'), reason).toBe(WHILE_WAITING[reason]);
    }
  });

  it('[T06] the line that the call cannot help is said alone while a confirmation waits, with the bill or without: its question is read again right after it', () => {
    for (const view of [VIEW, NO_FACTS]) {
      expect(refusalText(view, 'unsupported', null, 'waiting')).toBe("I can't help with that.");
    }
  });

  it('[T06] for example, a quantity out of range and two tasks at once, while a confirmation waits', () => {
    expect(refusalText(VIEW, 'quantityOutOfRange', null, 'waiting')).toBe(
      'A quantity must be from zero to ninety-nine. Nothing was sent.',
    );
    expect(refusalText(VIEW, 'oneThingAtATime', null, 'waiting')).toBe(
      'Please ask for one thing at a time.',
    );
  });

  it('[T12] with nothing waiting: the line that the call cannot help says what to say the first time and names no key, and has 0 for help from the second failure in a row on, which is also the form when none is given', () => {
    for (const reason of RESOLVE_REFUSALS) {
      expect(refusalText(VIEW, reason, COFFEE, 'first'), reason).toBe(FIRST[reason]);
      expect(refusalText(VIEW, reason, COFFEE, 'first'), reason).not.toMatch(/\bpress\b|\bkey\b/iu);
      expect(refusalText(VIEW, reason, COFFEE, 'later'), reason).toBe(LATER[reason]);
      expect(refusalText(VIEW, reason, COFFEE), reason).toBe(LATER[reason]);
    }
  });

  it('[T06] every refusal but the line that the call cannot help is worded the same in each form, with the bill or without', () => {
    for (const reason of RESOLVE_REFUSALS.filter((each) => each !== 'unsupported')) {
      for (const view of [VIEW, NO_FACTS]) {
        for (const form of FORMS) {
          expect(refusalText(view, reason, COFFEE, form), reason).toBe(
            refusalText(view, reason, COFFEE),
          );
        }
      }
    }
  });

  it('[T06] while a confirmation waits, no refusal says that it does or names a key', () => {
    for (const reason of RESOLVE_REFUSALS) {
      for (const view of [VIEW, NO_FACTS]) {
        const words = refusalText(view, reason, COFFEE, 'waiting');
        expect(words, reason).not.toMatch(NAMES_A_KEY);
        expect(words, reason).not.toMatch(/\bwaiting\b|\byour request\b|\boffer\b/iu);
      }
    }
  });
});

describe('[T06] the words of a resolution the resolver words itself', () => {
  it('[T06] a refusal is worded in the form it is said in, and as a later failure when none is given', () => {
    for (const reason of RESOLVE_REFUSALS) {
      for (const form of FORMS) {
        expect(
          resolutionText(VIEW, { kind: 'refuse', reason, item: COFFEE }, form),
          `${reason}, ${form}`,
        ).toBe(BY_FORM[form][reason]);
      }
    }
    expect(resolutionText(VIEW, { kind: 'refuse', reason: 'unsupported', item: null })).toBe(
      "I can't help with that. Press 0 for help.",
    );
  });

  it('[T06] a refusal names no key while a confirmation waits; a question back is worded the same', () => {
    expect(
      resolutionText(VIEW, { kind: 'refuse', reason: 'oneThingAtATime', item: null }, 'waiting'),
    ).toBe('Please ask for one thing at a time.');
    expect(
      resolutionText(VIEW, { kind: 'refuse', reason: 'unsupported', item: null }, 'waiting'),
    ).toBe("I can't help with that.");
    expect(
      resolutionText(
        VIEW,
        { kind: 'clarify', question: { kind: 'howManyRemain', item: COFFEE } },
        'waiting',
      ),
    ).toBe('How many should remain?');
  });
});
