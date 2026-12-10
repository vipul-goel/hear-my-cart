import { describe, expect, it } from 'vitest';

import {
  aboutItem,
  createResolverHarness,
  expectKind,
  expectNothingDrafted,
  isRemoval,
  replyWith,
} from './resolver-harness.js';

/*
 * Relative changes through the resolver. The model reports only the change the caller said; the
 * call computes the quantity that should remain from the register's current quantity, checks that
 * it is from 0 to 99, and proposes that absolute quantity. With no count said, the call asks how
 * many should remain and drafts nothing. On the sample basket instant coffee is at two.
 */

describe('[T04] relative changes become absolute quantities', () => {
  it.each(['Take one coffee off', 'One fewer coffee'])(
    '[T04] [T15] "%s" with coffee at two proposes the absolute quantity one',
    async (utterance) => {
      const h = createResolverHarness();
      h.model(
        utterance,
        aboutItem('coffee', (ref) => ({ kind: 'relativeQuantityDraft', ref, delta: -1 })),
      );
      expect(h.line('COF-I').quantity).toBe(2);

      const resolution = await h.say(utterance);
      expectKind(resolution, 'change');
      expect(resolution.change).toEqual({
        lineId: h.line('COF-I').lineId,
        proposal: { kind: 'setQuantity', quantity: 1 },
      });
      // The resolver only proposes: the draft is made when the change goes to its readback.
      expect(h.draftsRequested()).toBe(0);
    },
  );

  it('[T04] [T15] taking both packets of coffee off proposes removing the coffee', async () => {
    const h = createResolverHarness();
    h.model(
      'Take two coffees off',
      aboutItem('coffee', (ref) => ({ kind: 'relativeQuantityDraft', ref, delta: -2 })),
    );

    const resolution = await h.say('Take two coffees off');
    expectKind(resolution, 'change');
    expect(resolution.change.lineId).toBe(h.line('COF-I').lineId);
    expect(isRemoval(resolution.change.proposal), JSON.stringify(resolution.change.proposal)).toBe(
      true,
    );
  });

  const OUT_OF_RANGE: readonly (readonly [string, number])[] = [
    ['Add ninety-eight more coffees', 98],
    ['Take three coffees off', -3],
  ];

  it.each(OUT_OF_RANGE)(
    '[T04] [T15] "%s" with coffee at two is refused because the target is outside 0 to 99, and nothing is drafted',
    async (utterance, delta) => {
      const h = createResolverHarness();
      h.model(
        utterance,
        aboutItem('coffee', (ref) => ({ kind: 'relativeQuantityDraft', ref, delta })),
      );

      const resolution = await h.say(utterance);
      expectKind(resolution, 'refuse');
      expect(resolution.reason).toBe('quantityOutOfRange');
      expectNothingDrafted(h, resolution);
    },
  );

  it('[T04] [T15] a relative change with no count asks how many should remain, and nothing is drafted', async () => {
    const h = createResolverHarness();
    h.model('Take some of the coffee off', replyWith({ kind: 'clarify' }));

    const resolution = await h.say('Take some of the coffee off');
    expectKind(resolution, 'clarify');
    expect(resolution.question).toMatchObject({ kind: 'howManyRemain', item: { sku: 'COF-I' } });
    expectNothingDrafted(h, resolution);
  });
});
