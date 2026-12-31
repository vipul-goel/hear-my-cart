import type { Intent, IntentRef, OpenQuestion } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it, vi } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import type { BasketFacts, LineFacts } from '../../../services/facade.js';
import { itemIdOf, type ItemId } from './items.js';
import { checkLine, checkShape } from './validate.js';

/*
 * The checks after the provider's own. Steps 1 to 4 take the reply as any provider might give it,
 * malformed or not; step 5 takes lines from the fake facades' view of the sample basket.
 */

const INSTANT = itemIdOf({ sku: 'COF-I', variant: 'std' });
const TEA = itemIdOf({ sku: 'TEA', variant: 'std' });

/** The references of one request: r1 is instant coffee and r2 is tea. */
function keys(): (ref: IntentRef) => ItemId | undefined {
  const map = new Map<IntentRef, ItemId>([
    ['r1', INSTANT],
    ['r2', TEA],
  ]);
  return (ref) => map.get(ref);
}

function facts(lines?: Parameters<typeof createFakeFacades>[0]['lines']): {
  readonly view: () => BasketFacts;
  readonly fakes: ReturnType<typeof createFakeFacades>;
} {
  const fakes = createFakeFacades({ clock: createFakeScheduler(1_000_000), lines });
  return {
    fakes,
    view: () => {
      const view = fakes.query.view();
      if (!view.available) throw new Error('expected a view with facts');
      return view;
    },
  };
}

function lineOf(view: BasketFacts, sku: string): LineFacts | undefined {
  return view.lines.find((line) => line.item.sku === sku);
}

describe('validation of a reply: shape, kind, range and membership', () => {
  it('[T15] a reply of a kind outside the intent schema is refused', () => {
    for (const reply of [{ kind: 'approve' }, { kind: 'confirm', ref: 'r1' }, { kind: 'pay' }]) {
      expect(checkShape(reply, keys())).toEqual({ ok: false });
    }
  });

  it('[T15] a reply with an unknown property is refused', () => {
    expect(checkShape({ kind: 'removeDraft', ref: 'r1', confirmed: true }, keys())).toEqual({
      ok: false,
    });
    expect(checkShape({ kind: 'help', say: 'anything' }, keys())).toEqual({ ok: false });
  });

  it('[T12] a reply that does not parse is refused', () => {
    for (const reply of [undefined, null, 'help', 7, [], {}, { kind: 'query' }]) {
      expect(checkShape(reply, keys())).toEqual({ ok: false });
    }
  });

  it('[T12] a value whose properties cannot be read is refused without an exception', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('unreadable');
        },
        has() {
          throw new Error('unreadable');
        },
        ownKeys() {
          throw new Error('unreadable');
        },
      },
    );
    expect(checkShape(hostile, keys())).toEqual({ ok: false });
  });

  it('[T12] an item question without a reference is refused', () => {
    for (const field of ['quantity', 'unitPrice', 'linePrice', 'size'] as const) {
      expect(checkShape({ kind: 'query', field }, keys())).toEqual({ ok: false });
    }
  });

  it('[T12] a total question that names an item is refused', () => {
    expect(checkShape({ kind: 'query', field: 'total', ref: 'r1' }, keys())).toEqual({ ok: false });
  });

  it('[T12] a watch or a change without a reference is refused', () => {
    for (const reply of [
      { kind: 'watch' },
      { kind: 'removeDraft' },
      { kind: 'quantityDraft', absoluteQuantity: 1 },
      { kind: 'relativeQuantityDraft', delta: -1 },
      { kind: 'reviewDraft', subject: 'price' },
      { kind: 'reviewDraft', ref: 'r1' },
    ]) {
      expect(checkShape(reply, keys())).toEqual({ ok: false });
    }
  });

  it('[T12] an absolute quantity of 150, 100, -1 or 1.5 is refused', () => {
    for (const absoluteQuantity of [150, 100, -1, 1.5]) {
      expect(checkShape({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity }, keys())).toEqual({
        ok: false,
      });
    }
  });

  it('[T12] a relative change of 0, 1.5 or beyond 99 is refused', () => {
    for (const delta of [0, 1.5, -0.5, 100, -100]) {
      expect(checkShape({ kind: 'relativeQuantityDraft', ref: 'r1', delta }, keys())).toEqual({
        ok: false,
      });
    }
  });

  it('[T04] a reference that this request did not send is refused, even when a provider calls it valid', () => {
    for (const reply of [
      { kind: 'removeDraft', ref: 'r9' },
      { kind: 'query', field: 'quantity', ref: 'COF-F' },
      { kind: 'watch', ref: 'r3' },
      { kind: 'query', field: 'discount', ref: 'filter coffee' },
    ]) {
      expect(checkShape(reply, keys())).toEqual({ ok: false });
    }
  });

  it('[T04] the checks run in order: membership is not looked up after an earlier check fails', () => {
    const keyFor = vi.fn(keys());
    expect(checkShape({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 150 }, keyFor)).toEqual(
      { ok: false },
    );
    expect(checkShape({ kind: 'query', field: 'total', ref: 'r1' }, keyFor)).toEqual({ ok: false });
    expect(keyFor).not.toHaveBeenCalled();
    expect(checkShape({ kind: 'removeDraft', ref: 'r2' }, keyFor)).toEqual({
      ok: true,
      intent: { kind: 'removeDraft', ref: 'r2' },
      target: TEA,
    });
    expect(keyFor).toHaveBeenCalledTimes(1);
  });

  it('[T12] a lookup that throws is a reply that cannot be used', () => {
    const keyFor = (): ItemId => {
      throw new Error('broken');
    };
    expect(checkShape({ kind: 'watch', ref: 'r1' }, keyFor)).toEqual({ ok: false });
  });

  it('[F04] a known reference gives its item, and an intent with no reference gives none', () => {
    expect(checkShape({ kind: 'query', field: 'unitPrice', ref: 'r1' }, keys())).toEqual({
      ok: true,
      intent: { kind: 'query', field: 'unitPrice', ref: 'r1' },
      target: INSTANT,
    });
    const intents: Intent[] = [
      { kind: 'query', field: 'total' },
      { kind: 'query', field: 'discount' },
      { kind: 'alerts' },
      { kind: 'alerts', repeats: true },
      { kind: 'help' },
      { kind: 'repeat' },
      { kind: 'stopWatch' },
      { kind: 'finish' },
      { kind: 'clarify' },
      { kind: 'unsupported' },
    ];
    for (const intent of intents) {
      expect(checkShape(intent, keys())).toEqual({ ok: true, intent, target: null });
    }
  });
});

describe('validation of a reply that lists questions and requests', () => {
  const price: OpenQuestion = { ask: 'linePrice', of: 'named', refs: ['r1', 'r2'], number: 0 };
  const total: OpenQuestion = { ask: 'total', of: 'all', refs: [], number: 0 };
  const removal = { kind: 'removeDraft', ref: 'r2' } as const;

  it('[F02] several questions, and requests beside them, are read when every item was sent', () => {
    const intents: Intent[] = [
      { kind: 'questions', questions: [price, total] },
      { kind: 'questions', questions: [{ ...total, ask: 'line' }] },
      { kind: 'several', questions: [price], requests: [removal] },
      {
        kind: 'several',
        questions: [],
        requests: [removal, { kind: 'clarify', change: 'count', ref: 'r1' }],
      },
    ];
    for (const intent of intents) {
      expect(checkShape(intent, keys())).toEqual({ ok: true, intent, target: null });
    }
  });

  it('[F04] a request that lacks its count gives the item it names, and one that lacks its item none', () => {
    const count = { kind: 'clarify', change: 'count', ref: 'r2' } as const;
    expect(checkShape(count, keys())).toEqual({ ok: true, intent: count, target: TEA });
    const item = { kind: 'clarify', change: 'item' } as const;
    expect(checkShape(item, keys())).toEqual({ ok: true, intent: item, target: null });
    expect(checkShape({ ...count, ref: 'r9' }, keys())).toEqual({ ok: false });
  });

  it('[T04] one reference that was not sent, wherever it is, is refused with the whole reply', () => {
    for (const reply of [
      { kind: 'questions', questions: [total, { ...price, refs: ['r1', 'r9'] }] },
      { kind: 'several', questions: [{ ...price, refs: ['tea'] }], requests: [removal] },
      { kind: 'several', questions: [price], requests: [removal, { ...removal, ref: 's1' }] },
      {
        kind: 'several',
        questions: [price],
        requests: [{ kind: 'clarify', change: 'range', ref: 'r3' }],
      },
    ]) {
      expect(checkShape(reply, keys())).toEqual({ ok: false });
    }
    const broken = (): ItemId => {
      throw new Error('broken');
    };
    expect(checkShape({ kind: 'questions', questions: [price] }, broken)).toEqual({ ok: false });
  });

  it('[T12] a listed question or request that its kind does not allow is refused, and no item is looked up', () => {
    const keyFor = vi.fn(keys());
    for (const reply of [
      { kind: 'questions', questions: [] },
      { kind: 'questions', questions: [{ ...total, refs: ['r1'] }] },
      { kind: 'questions', questions: [{ ...price, of: 'all' }] },
      { kind: 'questions', questions: [{ ...price, refs: ['r1', 'r1'] }] },
      { kind: 'questions', questions: [{ ...price, number: 2 }] },
      { kind: 'questions', questions: [{ ...price, ask: 'totalIfQuantity', number: 100 }] },
      { kind: 'questions', questions: [{ ...price, ask: 'totalIfChange' }] },
      { kind: 'questions', questions: [{ ...price, note: 'x' }] },
      { kind: 'several', questions: [price], requests: [] },
      { kind: 'several', questions: [], requests: [removal] },
      { kind: 'several', questions: [price], requests: [{ kind: 'removeDraft' }] },
      { kind: 'several', questions: [price], requests: [{ kind: 'clarify' }] },
      {
        kind: 'several',
        questions: [price],
        requests: [{ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 150 }],
      },
      {
        kind: 'several',
        questions: [price],
        requests: [{ kind: 'relativeQuantityDraft', ref: 'r1', delta: 0 }],
      },
    ]) {
      expect(checkShape(reply, keyFor)).toEqual({ ok: false });
    }
    expect(keyFor).not.toHaveBeenCalled();
  });
});

describe("validation of a reply: the line's current state", () => {
  it('[F04] a line that was removed from the bill is not on the bill', () => {
    const { fakes, view } = facts();
    const removed = fakes.register.setQuantity('BRD', 0);
    expect(checkLine({ kind: 'removeDraft', ref: 'r1' }, removed)).toEqual({
      ok: false,
      refusal: 'notOnBill',
    });
    expect(lineOf(view(), 'BRD')).toBeUndefined();
  });

  it('[F04] an item that is only in the catalog is not on the bill', () => {
    const { view } = facts();
    for (const intent of [
      { kind: 'removeDraft', ref: 'r1' },
      { kind: 'query', field: 'quantity', ref: 'r1' },
      { kind: 'watch', ref: 'r1' },
    ] satisfies Intent[]) {
      expect(checkLine(intent, lineOf(view(), 'COF-F'))).toEqual({
        ok: false,
        refusal: 'notOnBill',
      });
    }
  });

  it('[F04] the quantity the line already has is no change', () => {
    const { view } = facts();
    expect(
      checkLine({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 2 }, lineOf(view(), 'COF-I')),
    ).toEqual({ ok: false, refusal: 'noChange' });
  });

  it('[F04] an absolute quantity is proposed as it is, and zero as a removal', () => {
    const { view } = facts();
    const coffee = lineOf(view(), 'COF-I');
    expect(checkLine({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1 }, coffee)).toEqual({
      ok: true,
      line: coffee,
      proposal: { kind: 'setQuantity', quantity: 1 },
    });
    expect(checkLine({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 0 }, coffee)).toEqual({
      ok: true,
      line: coffee,
      proposal: { kind: 'remove' },
    });
  });

  it('[T04] a relative change becomes the absolute target computed from the current quantity', () => {
    const { view } = facts();
    const coffee = lineOf(view(), 'COF-I');
    expect(checkLine({ kind: 'relativeQuantityDraft', ref: 'r1', delta: -1 }, coffee)).toEqual({
      ok: true,
      line: coffee,
      proposal: { kind: 'setQuantity', quantity: 1 },
    });
    expect(checkLine({ kind: 'relativeQuantityDraft', ref: 'r1', delta: 3 }, coffee)).toEqual({
      ok: true,
      line: coffee,
      proposal: { kind: 'setQuantity', quantity: 5 },
    });
    expect(checkLine({ kind: 'relativeQuantityDraft', ref: 'r1', delta: -2 }, coffee)).toEqual({
      ok: true,
      line: coffee,
      proposal: { kind: 'remove' },
    });
  });

  it('[T04] a relative target outside 0 to 99 is out of range', () => {
    const { view } = facts();
    const coffee = lineOf(view(), 'COF-I');
    expect(checkLine({ kind: 'relativeQuantityDraft', ref: 'r1', delta: 98 }, coffee)).toEqual({
      ok: false,
      refusal: 'quantityOutOfRange',
    });
    expect(checkLine({ kind: 'relativeQuantityDraft', ref: 'r1', delta: -3 }, coffee)).toEqual({
      ok: false,
      refusal: 'quantityOutOfRange',
    });
  });

  it('[F04] a review is a price or a discount review and carries no price', () => {
    const { view } = facts();
    const bread = lineOf(view(), 'BRD');
    expect(checkLine({ kind: 'reviewDraft', ref: 'r1', subject: 'price' }, bread)).toEqual({
      ok: true,
      line: bread,
      proposal: { kind: 'priceReview' },
    });
    expect(checkLine({ kind: 'reviewDraft', ref: 'r1', subject: 'discount' }, bread)).toEqual({
      ok: true,
      line: bread,
      proposal: { kind: 'discountReview' },
    });
  });

  it('[F04] a removal, a question and a watch of a line on the bill pass', () => {
    const { view } = facts();
    const tea = lineOf(view(), 'TEA');
    expect(checkLine({ kind: 'removeDraft', ref: 'r1' }, tea)).toEqual({
      ok: true,
      line: tea,
      proposal: { kind: 'remove' },
    });
    expect(checkLine({ kind: 'query', field: 'quantity', ref: 'r1' }, tea)).toEqual({
      ok: true,
      line: tea,
      proposal: null,
    });
    expect(checkLine({ kind: 'watch', ref: 'r1' }, tea)).toEqual({
      ok: true,
      line: tea,
      proposal: null,
    });
  });
});
