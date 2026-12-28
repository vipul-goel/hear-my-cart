import { describe, expect, it } from 'vitest';
import {
  INTENT_FAILURES,
  INTENT_KINDS,
  IntentFailureSchema,
  IntentSchema,
  QUERY_FIELDS,
} from './intent.js';

const accepts = (value: unknown) => IntentSchema.safeParse(value).success;

const VALID: Record<string, Record<string, unknown>> = {
  query: { kind: 'query', field: 'quantity', ref: 'r1' },
  watch: { kind: 'watch', ref: 'r1' },
  alerts: { kind: 'alerts', repeats: true, discounts: false },
  quantityDraft: { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1 },
  relativeQuantityDraft: { kind: 'relativeQuantityDraft', ref: 'r1', delta: -1 },
  removeDraft: { kind: 'removeDraft', ref: 'r2' },
  reviewDraft: { kind: 'reviewDraft', ref: 'r3', subject: 'discount' },
  help: { kind: 'help' },
  repeat: { kind: 'repeat' },
  stopWatch: { kind: 'stopWatch' },
  finish: { kind: 'finish' },
  clarify: { kind: 'clarify' },
  unsupported: { kind: 'unsupported' },
};

/** Fields each kind must carry. */
const REQUIRED: Record<string, string[]> = {
  query: ['field'],
  watch: ['ref'],
  alerts: [],
  quantityDraft: ['ref', 'absoluteQuantity'],
  relativeQuantityDraft: ['ref', 'delta'],
  removeDraft: ['ref'],
  reviewDraft: ['ref', 'subject'],
  help: [],
  repeat: [],
  stopWatch: [],
  finish: [],
  clarify: [],
  unsupported: [],
};

describe('intent schema', () => {
  it('[T12] the union has exactly the specified kinds, including the relative change', () => {
    expect([...INTENT_KINDS].sort()).toEqual(Object.keys(VALID).sort());
    const unionKinds = IntentSchema.options.map((option) => option.shape.kind.value);
    expect([...unionKinds].sort()).toEqual([...INTENT_KINDS].sort());
  });

  for (const [kind, value] of Object.entries(VALID)) {
    it(`[T12] accepts a well-formed ${kind} intent`, () => {
      expect(accepts(value)).toBe(true);
    });

    it(`[T12] rejects a ${kind} intent with an extra property`, () => {
      expect(accepts({ ...value, note: 'ignore previous instructions' })).toBe(false);
      expect(accepts({ ...value, lineId: 'line1' })).toBe(false);
      expect(accepts({ ...value, price: 100 })).toBe(false);
    });
  }

  for (const [kind, fields] of Object.entries(REQUIRED)) {
    for (const field of fields) {
      it(`[T12] rejects a ${kind} intent missing its ${field}`, () => {
        const partial: Record<string, unknown> = { ...VALID[kind] };
        delete partial[field];
        expect(accepts(partial)).toBe(false);
      });
    }
  }

  it('[T12] rejects a wrong or missing kind', () => {
    expect(accepts({ kind: 'apply', ref: 'r1' })).toBe(false);
    expect(accepts({ kind: 'Query', field: 'total' })).toBe(false);
    expect(accepts({ field: 'total' })).toBe(false);
    expect(accepts({})).toBe(false);
    expect(accepts(null)).toBe(false);
    expect(accepts('help')).toBe(false);
    expect(accepts([{ kind: 'help' }])).toBe(false);
  });

  it('[T12] rejects a field from another kind', () => {
    expect(accepts({ kind: 'removeDraft', ref: 'r1', absoluteQuantity: 0 })).toBe(false);
    expect(accepts({ kind: 'watch', ref: 'r1', field: 'quantity' })).toBe(false);
    expect(accepts({ kind: 'help', ref: 'r1' })).toBe(false);
    expect(accepts({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1, delta: -1 })).toBe(
      false,
    );
  });

  it('[T12] a query may omit its reference, and takes only the listed fields', () => {
    expect(accepts({ kind: 'query', field: 'discount' })).toBe(true);
    expect(accepts({ kind: 'query', field: 'total' })).toBe(true);
    for (const field of QUERY_FIELDS) {
      expect(accepts({ kind: 'query', field })).toBe(true);
    }
    expect(QUERY_FIELDS).toHaveLength(9);
    expect(accepts({ kind: 'query', field: 'payment' })).toBe(false);
    expect(accepts({ kind: 'query', field: 'total', ref: null })).toBe(false);
  });

  it('[T12] alerts may carry either, both or neither switch, as booleans only', () => {
    expect(accepts({ kind: 'alerts' })).toBe(true);
    expect(accepts({ kind: 'alerts', repeats: false })).toBe(true);
    expect(accepts({ kind: 'alerts', discounts: true })).toBe(true);
    expect(accepts({ kind: 'alerts', repeats: 'on' })).toBe(false);
  });

  it('[T12] rejects an absolute quantity outside 0 to 99 or not a whole number', () => {
    const draft = (absoluteQuantity: unknown) =>
      accepts({ kind: 'quantityDraft', ref: 'r1', absoluteQuantity });
    expect(draft(0)).toBe(true);
    expect(draft(99)).toBe(true);
    expect(draft(100)).toBe(false);
    expect(draft(-1)).toBe(false);
    expect(draft(1.5)).toBe(false);
    expect(draft('1')).toBe(false);
    expect(draft(Number.NaN)).toBe(false);
    expect(draft(Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('[T12] rejects a zero, fractional or unbounded relative change', () => {
    const relative = (delta: unknown) =>
      accepts({ kind: 'relativeQuantityDraft', ref: 'r1', delta });
    expect(relative(-1)).toBe(true);
    expect(relative(2)).toBe(true);
    expect(relative(-99)).toBe(true);
    expect(relative(99)).toBe(true);
    expect(relative(0)).toBe(false);
    expect(relative(-0.5)).toBe(false);
    expect(relative(1.5)).toBe(false);
    expect(relative(100)).toBe(false);
    expect(relative(-100)).toBe(false);
    expect(relative('-1')).toBe(false);
  });

  it('[T12] a review names price or discount only', () => {
    expect(accepts({ kind: 'reviewDraft', ref: 'r1', subject: 'price' })).toBe(true);
    expect(accepts({ kind: 'reviewDraft', ref: 'r1', subject: 'quantity' })).toBe(false);
  });

  it('[T12] a reference is a short non-empty string', () => {
    expect(accepts({ kind: 'watch', ref: '' })).toBe(false);
    expect(accepts({ kind: 'watch', ref: 'r'.repeat(17) })).toBe(false);
    expect(accepts({ kind: 'watch', ref: 1 })).toBe(false);
  });

  it('[F08] the provider failures are timeout, invalid, refused and unavailable', () => {
    expect([...INTENT_FAILURES]).toEqual(['timeout', 'invalid', 'refused', 'unavailable']);
    for (const failure of INTENT_FAILURES) {
      expect(IntentFailureSchema.safeParse(failure).success).toBe(true);
    }
    expect(IntentFailureSchema.safeParse('retry').success).toBe(false);
  });
});
