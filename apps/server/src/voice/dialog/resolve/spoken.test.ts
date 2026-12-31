import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem } from '../../../services/facade.js';
import { RESOLVE_REFUSALS } from '../types.js';
import {
  HOW_MANY_REMAIN,
  clarifyText,
  countInWords,
  recoveryText,
  refusalText,
  resolutionText,
} from './spoken.js';

/*
 * The words of the resolutions the resolver words itself. They come from the resolution and the
 * view as it is when they are said, never from what the caller or the model said.
 */

function facades(): ReturnType<typeof createFakeFacades> {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000) });
}

function itemOf(fakes: ReturnType<typeof createFakeFacades>, sku: string): SpokenItem {
  const view = fakes.query.view();
  if (!view.available) throw new Error('expected a view with facts');
  const found = view.catalog.find((item) => item.sku === sku);
  if (found === undefined) throw new Error('expected a catalog item');
  return found;
}

const KEYPAD = 'Press the hash key for the keypad menu, or 0 for help.';

describe('[F04] questions back', () => {
  it('[F04] which item, by the items the application offers', () => {
    const fakes = facades();
    const instant = itemOf(fakes, 'COF-I');
    const filter = itemOf(fakes, 'COF-F');
    expect(clarifyText({ kind: 'whichItem', items: [] })).toBe('Which item do you mean?');
    expect(clarifyText({ kind: 'whichItem', items: [instant] })).toBe(
      'Do you mean instant coffee?',
    );
    expect(clarifyText({ kind: 'whichItem', items: [instant, filter] })).toBe(
      'Which coffee do you mean: instant coffee or filter coffee?',
    );
    expect(
      clarifyText({
        kind: 'whichItem',
        items: [instant, itemOf(fakes, 'RIC'), itemOf(fakes, 'TEA')],
      }),
    ).toBe('Which item do you mean: instant coffee, rice or tea?');
  });

  it('[T04] a missing count is asked exactly so', () => {
    const fakes = facades();
    expect(clarifyText({ kind: 'howManyRemain', item: itemOf(fakes, 'COF-I') })).toBe(
      'How many should remain?',
    );
    expect(HOW_MANY_REMAIN).toBe('How many should remain?');
  });
});

describe('[F04] refusals', () => {
  it('[F04] each refusal has its own words', () => {
    const fakes = facades();
    const view = fakes.query.view();
    const instant = itemOf(fakes, 'COF-I');
    const filter = itemOf(fakes, 'COF-F');
    expect(refusalText(view, 'unsupported', null)).toBe(
      "I can't help with that. Press 0 for help.",
    );
    expect(refusalText(view, 'notARequest', null)).toBe(
      'I did not take that as a request. Nothing was sent.',
    );
    expect(refusalText(view, 'notOnBill', filter)).toBe('Filter coffee is not on the bill.');
    expect(refusalText(view, 'notOnBill', null)).toBe('Nothing was sent.');
    expect(refusalText(view, 'quantityOutOfRange', instant)).toBe(
      'A quantity must be from zero to ninety-nine. Nothing was sent.',
    );
    expect(refusalText(view, 'noChange', instant)).toBe(
      'Nothing was sent. The bill shows two packets of instant coffee.',
    );
    expect(refusalText(view, 'unavailable', null)).toBe('I cannot check the bill right now.');
    const all = new Set(RESOLVE_REFUSALS.map((reason) => refusalText(view, reason, instant)));
    expect(all.size).toBe(RESOLVE_REFUSALS.length);
  });

  it('[F04] the quantity in a no-change line is read from the view when it is said', () => {
    const fakes = facades();
    const bread = itemOf(fakes, 'BRD');
    expect(refusalText(fakes.query.view(), 'noChange', bread)).toBe(
      'Nothing was sent. The bill shows one loaf of bread.',
    );
    // The line is gone: no quantity is said, and nothing implies the bill matches the request.
    fakes.register.setQuantity('BRD', 0);
    expect(refusalText(fakes.query.view(), 'noChange', bread)).toBe('Nothing was sent.');
    // The view gives no facts: nothing about the item is said.
    fakes.register.setAvailability('stale');
    expect(refusalText(fakes.query.view(), 'noChange', itemOf(facades(), 'COF-I'))).toBe(
      'Nothing was sent.',
    );
    expect(refusalText(fakes.query.view(), 'noChange', null)).toBe('Nothing was sent.');
  });

  it('[F04] "not on the bill" is said only while the view shows the item off the bill', () => {
    const fakes = facades();
    const filter = itemOf(fakes, 'COF-F');
    expect(refusalText(fakes.query.view(), 'notOnBill', filter)).toBe(
      'Filter coffee is not on the bill.',
    );
    // The item is on the bill by the time the words are said.
    fakes.register.scan('COF-F');
    expect(refusalText(fakes.query.view(), 'notOnBill', filter)).toBe('Nothing was sent.');
    fakes.register.setQuantity('COF-F', 0);
    expect(refusalText(fakes.query.view(), 'notOnBill', filter)).toBe(
      'Filter coffee is not on the bill.',
    );
    for (const reason of ['stale', 'gap'] as const) {
      fakes.register.setAvailability(reason);
      expect(refusalText(fakes.query.view(), 'notOnBill', filter)).toBe('Nothing was sent.');
      expect(refusalText(fakes.query.view(), 'notOnBill', null)).toBe('Nothing was sent.');
    }
  });

  it('[F04] no refusal says that the bill already matches what was asked', () => {
    const fakes = facades();
    const items = [null, itemOf(fakes, 'COF-I'), itemOf(fakes, 'COF-F')];
    const views = [fakes.query.view()];
    fakes.register.setAvailability('gap');
    views.push(fakes.query.view());
    for (const view of views) {
      for (const reason of RESOLVE_REFUSALS) {
        for (const item of items) {
          expect(refusalText(view, reason, item)).not.toMatch(/already/iu);
        }
      }
    }
  });
});

describe('[T12] the recovery prompt', () => {
  it('[T12] a failure and the clarification limit both name the keypad options', () => {
    for (const reason of ['timeout', 'invalid', 'refused', 'unavailable'] as const) {
      expect(recoveryText(reason)).toBe(`Sorry, I didn't catch that. ${KEYPAD}`);
    }
    expect(recoveryText('clarificationLimit')).toBe(`You can use the keypad instead. ${KEYPAD}`);
  });

  it("[T12] only the resolver's own resolutions are worded here", () => {
    const view = facades().query.view();
    expect(resolutionText(view, { kind: 'recover', reason: 'timeout' })).toBe(
      `Sorry, I didn't catch that. ${KEYPAD}`,
    );
    expect(resolutionText(view, { kind: 'refuse', reason: 'notARequest', item: null })).toBe(
      'I did not take that as a request. Nothing was sent.',
    );
    expect(
      resolutionText(view, { kind: 'clarify', question: { kind: 'whichItem', items: [] } }),
    ).toBe('Which item do you mean?');
    for (const resolution of [
      { kind: 'help' },
      { kind: 'status' },
      { kind: 'abandoned' },
    ] as const) {
      expect(resolutionText(view, resolution)).toBeNull();
    }
  });

  it('[F04] counts are said in words', () => {
    expect(countInWords(0)).toBe('zero');
    expect(countInWords(2)).toBe('two');
    expect(countInWords(20)).toBe('twenty');
    expect(countInWords(42)).toBe('forty two');
    expect(countInWords(99)).toBe('ninety nine');
    expect(countInWords(100)).toBeNull();
    expect(countInWords(1.5)).toBeNull();
  });
});
