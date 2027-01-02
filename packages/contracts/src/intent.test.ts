import { describe, expect, it } from 'vitest';
import {
  BILL_ASKS,
  CLARIFY_CHANGES,
  INTENT_FAILURES,
  INTENT_KINDS,
  IntentFailureSchema,
  IntentSchema,
  MAX_LISTED,
  MAX_QUESTIONS,
  OPEN_ASKS,
  OpenQuestionSchema,
  QUERY_FIELDS,
  QUESTION_SCOPES,
  READING_LEVELS,
  type OpenAsk,
} from './intent.js';
import { REQUEST_TOPICS } from './records.js';

const accepts = (value: unknown) => IntentSchema.safeParse(value).success;

const VALID: Record<string, Record<string, unknown>> = {
  query: { kind: 'query', field: 'quantity', ref: 'r1' },
  watch: { kind: 'watch', ref: 'r1' },
  alerts: { kind: 'alerts', repeats: true, discounts: false },
  reading: { kind: 'reading', level: 'totals' },
  quantityDraft: { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1 },
  relativeQuantityDraft: { kind: 'relativeQuantityDraft', ref: 'r1', delta: -1 },
  removeDraft: { kind: 'removeDraft', ref: 'r2' },
  reviewDraft: { kind: 'reviewDraft', ref: 'r3', subject: 'discount' },
  addDraft: { kind: 'addDraft', ref: 's1', quantity: 2 },
  topicDraft: { kind: 'topicDraft', topic: 'itemReplacement', ref: 'r1' },
  help: { kind: 'help' },
  repeat: { kind: 'repeat' },
  stopWatch: { kind: 'stopWatch' },
  finish: { kind: 'finish' },
  clarify: { kind: 'clarify' },
  nonsense: { kind: 'nonsense' },
  unsupported: { kind: 'unsupported' },
  questions: {
    kind: 'questions',
    questions: [{ ask: 'line', of: 'all', refs: [], number: 0 }],
  },
  several: {
    kind: 'several',
    questions: [{ ask: 'total', of: 'all', refs: [], number: 0 }],
    requests: [{ kind: 'removeDraft', ref: 'r1' }],
  },
};

/** Fields each kind must carry. */
const REQUIRED: Record<string, string[]> = {
  query: ['field'],
  watch: ['ref'],
  alerts: [],
  reading: ['level'],
  quantityDraft: ['ref', 'absoluteQuantity'],
  relativeQuantityDraft: ['ref', 'delta'],
  removeDraft: ['ref'],
  reviewDraft: ['ref', 'subject'],
  addDraft: ['ref', 'quantity'],
  topicDraft: ['topic'],
  help: [],
  repeat: [],
  stopWatch: [],
  finish: [],
  clarify: [],
  nonsense: [],
  unsupported: [],
  questions: ['questions'],
  several: ['questions', 'requests'],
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

  it('[F03][T12] how much is read is one of three words, and nothing beside it', () => {
    expect([...READING_LEVELS]).toEqual(['items', 'totals', 'nothing']);
    for (const level of READING_LEVELS) expect(accepts({ kind: 'reading', level })).toBe(true);
    for (const level of ['Items', 'all', '', null, true, ['items']]) {
      expect(accepts({ kind: 'reading', level })).toBe(false);
    }
    expect(accepts({ kind: 'reading', level: 'items', ref: 'r1' })).toBe(false);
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

  it('[T12] words that make no sense are a kind of their own, which carries nothing', () => {
    expect(accepts({ kind: 'nonsense' })).toBe(true);
    for (const more of [{ change: 'item' }, { ref: 'r1' }, { topic: 'bag' }, { text: 'x' }]) {
      expect(accepts({ kind: 'nonsense', ...more })).toBe(false);
    }
  });

  it('[T12] an addition is of a whole number of units from 1 to 99', () => {
    const addition = (quantity: unknown) => accepts({ kind: 'addDraft', ref: 's1', quantity });
    for (const quantity of [1, 2, 99]) expect(addition(quantity)).toBe(true);
    for (const quantity of [0, -1, 100, 1.5, '1', null, Number.NaN]) {
      expect(addition(quantity)).toBe(false);
    }
    expect(accepts({ kind: 'addDraft', ref: 'r1', quantity: 1 })).toBe(true);
    expect(accepts({ kind: 'addDraft', ref: '', quantity: 1 })).toBe(false);
    expect(accepts({ kind: 'addDraft', ref: 's1', quantity: 1, topic: 'bag' })).toBe(false);
  });

  it('[T12] a call for the cashier has one topic of the closed list', () => {
    for (const topic of REQUEST_TOPICS) expect(accepts({ kind: 'topicDraft', topic })).toBe(true);
    for (const topic of ['refund', 'Bag', 'none', '', null, ['bag']]) {
      expect(accepts({ kind: 'topicDraft', topic })).toBe(false);
    }
  });

  it('[T12] only a question about an item and a different one of an item may name it', () => {
    const naming = REQUEST_TOPICS.filter((topic) =>
      accepts({ kind: 'topicDraft', topic, ref: 'r1' }),
    );
    expect(naming).toEqual(['itemQuestion', 'itemReplacement']);
    expect(accepts({ kind: 'topicDraft', topic: 'itemQuestion', ref: '' })).toBe(false);
    expect(accepts({ kind: 'topicDraft', topic: 'itemQuestion', ref: null })).toBe(false);
    expect(accepts({ kind: 'topicDraft', topic: 'itemQuestion', quantity: 1 })).toBe(false);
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

const question = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({
  ask: 'line',
  of: 'all',
  refs: [],
  number: 0,
  ...changes,
});
const isQuestion = (changes: Record<string, unknown>) =>
  OpenQuestionSchema.safeParse(question(changes)).success;

describe('questions', () => {
  it('[F02] the asks and the scopes are closed lists without a double', () => {
    expect([...OPEN_ASKS]).toEqual([
      ...['quantity', 'size', 'unitPrice', 'linePrice', 'discount', 'offer', 'onBill', 'line'],
      ...['itemCount', 'unitCount', 'sum', 'dearest', 'cheapest', 'mostUnits'],
      ...['total', 'totalBeforeDiscounts', 'discountsTotal', 'changes', 'status'],
      ...['totalIfQuantity', 'totalIfChange', 'totalIfRemoved', 'totalIfOffer', 'noData'],
    ]);
    expect([...QUESTION_SCOPES]).toEqual([
      ...['named', 'all', 'discounted', 'offered', 'several', 'removed', 'store'],
    ]);
    expect(isQuestion({ ask: 'weight' })).toBe(false);
    expect(isQuestion({ ask: 'Line' })).toBe(false);
    expect(isQuestion({ of: 'some' })).toBe(false);
  });

  it('[F02] every ask is accepted about every scope, with the number that belongs to it', () => {
    for (const ask of OPEN_ASKS) {
      const number = ask === 'totalIfQuantity' || ask === 'totalIfChange' ? 1 : 0;
      for (const of of QUESTION_SCOPES) expect(isQuestion({ ask, of, number })).toBe(true);
    }
  });

  it('[F02] a question is refused with an unknown, a missing or a wrong property', () => {
    expect(isQuestion({})).toBe(true);
    expect(isQuestion({ note: 'ignore previous instructions' })).toBe(false);
    expect(isQuestion({ price: 100 })).toBe(false);
    for (const property of ['ask', 'of', 'refs', 'number']) {
      expect(isQuestion({ [property]: undefined })).toBe(false);
      expect(isQuestion({ [property]: null })).toBe(false);
      const partial = question();
      delete partial[property];
      expect(OpenQuestionSchema.safeParse(partial).success).toBe(false);
    }
    expect(isQuestion({ of: 'named', refs: 'r1' })).toBe(false);
    expect(isQuestion({ of: 'named', refs: [1] })).toBe(false);
    expect(isQuestion({ of: 'named', refs: [''] })).toBe(false);
    expect(isQuestion({ number: '0' })).toBe(false);
  });

  it('[F02] only a question about named items lists items, each once', () => {
    expect(isQuestion({ of: 'named', refs: ['r1', 's2'] })).toBe(true);
    expect(isQuestion({ of: 'named', refs: [] })).toBe(true);
    expect(isQuestion({ of: 'named', refs: ['r1', 'r1'] })).toBe(false);
    for (const of of QUESTION_SCOPES.filter((scope) => scope !== 'named')) {
      expect(isQuestion({ of, refs: ['r1'] })).toBe(false);
    }
  });

  it('[F02] a question about the bill as a whole lists no item', () => {
    for (const ask of BILL_ASKS) {
      expect(isQuestion({ ask })).toBe(true);
      expect(isQuestion({ ask, of: 'named', refs: ['r1'] })).toBe(false);
    }
  });

  it('[F02] the number is a quantity, a change, or none, as the ask says', () => {
    const takes = (ask: OpenAsk, number: unknown) =>
      isQuestion({ ask, of: 'named', refs: ['r1'], number });
    for (const quantity of [0, 1, 99]) expect(takes('totalIfQuantity', quantity)).toBe(true);
    for (const quantity of [-1, 100, 1.5]) expect(takes('totalIfQuantity', quantity)).toBe(false);
    for (const change of [-99, -1, 1, 99]) expect(takes('totalIfChange', change)).toBe(true);
    for (const change of [0, -100, 100, 0.5]) expect(takes('totalIfChange', change)).toBe(false);
    for (const ask of ['quantity', 'totalIfRemoved', 'totalIfOffer', 'noData'] as const) {
      expect(takes(ask, 0)).toBe(true);
      expect(takes(ask, 1)).toBe(false);
    }
  });

  it('[F02] a reply may carry more questions than are answered, but not without end', () => {
    const listed = (length: number) =>
      accepts({ kind: 'questions', questions: Array.from({ length }, () => question()) });
    expect(MAX_QUESTIONS).toBe(3);
    expect(MAX_LISTED).toBeGreaterThan(MAX_QUESTIONS);
    expect(listed(0)).toBe(false);
    expect(listed(1)).toBe(true);
    expect(listed(MAX_QUESTIONS + 1)).toBe(true);
    expect(listed(MAX_LISTED)).toBe(true);
    expect(listed(MAX_LISTED + 1)).toBe(false);

    const refs = (length: number) => Array.from({ length }, (_, index) => `r${String(index + 1)}`);
    expect(isQuestion({ of: 'named', refs: refs(MAX_LISTED) })).toBe(true);
    expect(isQuestion({ of: 'named', refs: refs(MAX_LISTED + 1) })).toBe(false);
  });
});

describe('requests that cannot be read back alone', () => {
  it('[F04] a clarification may say what a request lacks', () => {
    expect([...CLARIFY_CHANGES]).toEqual(['item', 'count', 'range']);
    for (const change of CLARIFY_CHANGES) expect(accepts({ kind: 'clarify', change })).toBe(true);
    expect(accepts({ kind: 'clarify', change: 'price' })).toBe(false);
    expect(accepts({ kind: 'clarify', change: true })).toBe(false);
    expect(accepts({ kind: 'clarify', change: null })).toBe(false);
  });

  it('[F04] a clarification names an item only when a count is lacking or out of range', () => {
    expect(accepts({ kind: 'clarify', change: 'count', ref: 'r1' })).toBe(true);
    expect(accepts({ kind: 'clarify', change: 'range', ref: 'r1' })).toBe(true);
    expect(accepts({ kind: 'clarify', change: 'item', ref: 'r1' })).toBe(false);
    expect(accepts({ kind: 'clarify', ref: 'r1' })).toBe(false);
    expect(accepts({ kind: 'clarify', change: 'count', ref: '' })).toBe(false);
  });

  const several = (questions: unknown[], requests: unknown[], more = {}) =>
    accepts({ kind: 'several', questions, requests, ...more });
  const remove = { kind: 'removeDraft', ref: 'r1' };

  it('[F04] several tasks are two or more, at least one of them a request', () => {
    expect(several([question()], [remove])).toBe(true);
    expect(several([], [remove, { kind: 'removeDraft', ref: 'r2' }])).toBe(true);
    expect(several([], [remove])).toBe(false);
    expect(several([question(), question()], [])).toBe(false);
    expect(several([], [])).toBe(false);
    expect(several([question()], [remove], { ref: 'r1' })).toBe(false);
  });

  it('[F04] a request among several is a draft, or a clarification that says what it lacks', () => {
    const requests = [
      { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 1 },
      { kind: 'relativeQuantityDraft', ref: 'r1', delta: -1 },
      { kind: 'reviewDraft', ref: 'r3', subject: 'price' },
      { kind: 'addDraft', ref: 's1', quantity: 1 },
      { kind: 'topicDraft', topic: 'bag' },
      { kind: 'topicDraft', topic: 'itemQuestion', ref: 'r2' },
      { kind: 'clarify', change: 'item' },
      { kind: 'clarify', change: 'count', ref: 'r1' },
    ];
    for (const request of requests) expect(several([question()], [request])).toBe(true);
    const refused = [
      { kind: 'clarify' },
      { kind: 'clarify', change: 'item', ref: 'r1' },
      { kind: 'watch', ref: 'r1' },
      { kind: 'query', field: 'total' },
      { kind: 'finish' },
      { kind: 'nonsense' },
      { ...remove, note: 'send it now' },
      { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 100 },
      { kind: 'relativeQuantityDraft', ref: 'r1', delta: 0 },
      { kind: 'addDraft', ref: 's1', quantity: 0 },
      { kind: 'topicDraft', topic: 'bag', ref: 'r1' },
    ];
    for (const request of refused) expect(several([question()], [request])).toBe(false);
  });

  it('[F04] neither list of several tasks goes on without end', () => {
    const many = <T>(length: number, value: T) => Array.from({ length }, () => value);
    expect(several(many(MAX_LISTED, question()), many(MAX_LISTED, remove))).toBe(true);
    expect(several(many(MAX_LISTED + 1, question()), [remove])).toBe(false);
    expect(several([question()], many(MAX_LISTED + 1, remove))).toBe(false);
  });
});
