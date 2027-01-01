import {
  CLARIFY_CHANGES,
  IntentSchema,
  OPEN_ASKS,
  QUESTION_SCOPES,
  READING_LEVELS,
  type Intent,
  type IntentRequest,
  type OpenQuestion,
  type QueryField,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import basket from '../../../../../fixtures/basket.json' with { type: 'json' };
import list from '../../../../../fixtures/utterances.json' with { type: 'json' };
import { buildIntentContext } from '../context/index.js';
import {
  REPLY_REQUESTS,
  intentOfReply,
  type IntentReply,
  type ReplyQuestion,
  type ReplyRequest,
} from '../live/reply.js';
import { validateIntent } from '../proposal/index.js';
import { defaultFakeIntent } from './index.js';

/*
 * The list of sentences that the comparison script sends to a live model. A run costs money, so a
 * mistake in the list must show here: an expected answer that no reply can give would count a right
 * reply as wrong, and a kind of question that is missing would never be tried.
 */

/** The longest list: each entry is one paid request to each model. */
const MOST_ENTRIES = 200;

interface Entry {
  readonly id: string;
  readonly utterance: string;
  readonly candidates: readonly string[];
  readonly recentTurns?: readonly { readonly speaker: string; readonly text: string }[];
  readonly pendingClarification?: { readonly kind: string; readonly candidates: readonly string[] };
  readonly expected: unknown;
  readonly alsoAccepted?: readonly unknown[];
  readonly note?: string;
}
const ENTRIES: readonly Entry[] = list.utterances;
const LABELS = new Map(basket.catalog.map(({ sku, name, size }) => [sku, `${name} ${size}`]));

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every SKU an answer names, wherever it holds it, and the answer with the references instead. */
function withRefs(
  answer: unknown,
  refOf: (sku: string) => string,
): { readonly skus: readonly string[]; readonly mapped: unknown } {
  const skus: string[] = [];
  const rename = (sku: unknown): string => {
    skus.push(String(sku));
    return refOf(String(sku));
  };
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isRecord(value)) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, held]) => {
        if (key === 'ref') return [key, rename(held)];
        if (key === 'refs' && Array.isArray(held)) return [key, held.map(rename)];
        return [key, walk(held)];
      }),
    );
  };
  return { mapped: walk(answer), skus };
}

/** What is sent for an entry: its candidates as the bill, the rest of the catalog as the store's. */
function sentFor({ utterance, candidates }: Entry) {
  const listed = (skus: readonly string[]) =>
    skus.map((sku) => ({ key: sku, label: LABELS.get(sku) ?? '' }));
  const built = buildIntentContext({
    utterance,
    candidates: listed(candidates),
    storeItems: listed([...LABELS.keys()].filter((sku) => !candidates.includes(sku))),
    recentTurns: [],
    pendingClarification: null,
  });
  const { context } = built;
  const refs = new Map(
    [...context.candidates, ...(context.storeItems ?? [])].map(({ ref }) => [
      built.keyFor(ref),
      ref,
    ]),
  );
  return { context, refOf: (sku: string) => refs.get(sku) ?? 'unknown' };
}

const askedOf = ({ ask, of, refs, number }: OpenQuestion): ReplyQuestion => ({
  ask,
  of,
  items: [...refs],
  number,
});
const factAsked = (field: QueryField, ref: string | undefined): ReplyQuestion => {
  if (field === 'repeats') return { ask: 'quantity', of: 'several', items: [], number: 0 };
  return ref === undefined
    ? { ask: field, of: 'all', items: [], number: 0 }
    : { ask: field, of: 'named', items: [ref], number: 0 };
};

/** A request as the reply form holds it. */
function wantedOf(request: IntentRequest): ReplyRequest {
  switch (request.kind) {
    case 'quantityDraft':
      return { do: 'setQuantity', items: [request.ref], number: request.absoluteQuantity };
    case 'relativeQuantityDraft':
      return { do: 'changeQuantity', items: [request.ref], number: request.delta };
    case 'removeDraft':
      return { do: 'remove', items: [request.ref], number: 0 };
    case 'reviewDraft':
      return {
        do: request.subject === 'price' ? 'checkPrice' : 'checkDiscount',
        items: [request.ref],
        number: 0,
      };
    case 'clarify':
      return {
        do: request.change === 'range' ? 'setQuantity' : 'changeQuantity',
        items: request.ref === undefined ? [] : [request.ref],
        number: request.change === 'range' ? 100 : 0,
      };
  }
}

/** A filled-in reply form that stands for an answer. */
function replyFor(intent: Intent): IntentReply['intent'] {
  const asks = (questions: ReplyQuestion[], requests: ReplyRequest[]): IntentReply['intent'] => ({
    kind: 'asks',
    questions,
    requests,
  });
  switch (intent.kind) {
    case 'query':
      return asks([factAsked(intent.field, intent.ref)], []);
    case 'questions':
      return asks(intent.questions.map(askedOf), []);
    case 'several':
      return asks(intent.questions.map(askedOf), intent.requests.map(wantedOf));
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'reviewDraft':
      return asks([], [wantedOf(intent)]);
    case 'clarify':
      return intent.change === undefined ? { kind: 'clarify' } : asks([], [wantedOf(intent)]);
    case 'watch':
      return { kind: 'watch', items: [intent.ref] };
    case 'alerts': {
      const settings = (wanted: boolean) =>
        (['repeats', 'discounts'] as const).filter((setting) => intent[setting] === wanted);
      return { kind: 'alerts', turnOn: settings(true), turnOff: settings(false) };
    }
    case 'reading': {
      const words = { items: 'readItems', totals: 'readTotals', nothing: 'readNothing' } as const;
      return { kind: words[intent.level] };
    }
    default:
      return { kind: intent.kind };
  }
}

/** What is wrong with a list, a line for each fault; none when it can be sent. */
function faultsOf(entries: readonly Entry[]): readonly string[] {
  const faults: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const { id, candidates, pendingClarification: pending, alsoAccepted = [], note = '' } = entry;
    const add = (fault: string) => faults.push(`${id}: ${fault}`);
    if (seen.has(id)) add('the id is used twice');
    seen.add(id);
    if (new Set(candidates).size !== candidates.length) add('an item is on the bill twice');
    for (const sku of [...candidates, ...(pending?.candidates ?? [])]) {
      if (!LABELS.has(sku)) add(`"${sku}" is not in the catalog`);
    }
    if (alsoAccepted.length > 0 && note === '') add('no reason is given for the other answers');

    const { context, refOf } = sentFor(entry);
    const forms = new Set<string>();
    for (const answer of [entry.expected, ...alsoAccepted]) {
      const { mapped, skus } = withRefs(answer, refOf);
      for (const sku of skus) if (!LABELS.has(sku)) add(`"${sku}" is not in the catalog`);
      const parsed = IntentSchema.safeParse(mapped);
      if (!parsed.success) {
        add('an answer is no intent');
        continue;
      }
      if (!validateIntent(mapped, context).ok) add('an answer would not be accepted as a reply');
      const reply = { intent: replyFor(parsed.data) };
      const given = JSON.stringify(sorted(intentOfReply(reply)));
      if (given !== JSON.stringify(sorted(parsed.data))) add('no reply form comes to an answer');
      if (forms.has(given)) add('an answer is listed twice');
      forms.add(given);
    }
  }
  return faults;
}

/** The same value with the properties of every object in one order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sorted(value[key])]),
  );
}

/** What each sentence is expected to ask and want, as the reply form names it. */
const TASKS = ENTRIES.map((entry) => {
  const { refOf } = sentFor(entry);
  const parsed = IntentSchema.safeParse(withRefs(entry.expected, refOf).mapped);
  if (!parsed.success) return { id: entry.id, questions: [], requests: [], intent: null };
  const intent = parsed.data;
  const reply = replyFor(intent);
  const { questions, requests } = reply.kind === 'asks' ? reply : { questions: [], requests: [] };
  return { id: entry.id, questions, requests, intent };
});
const count = (holds: (task: (typeof TASKS)[number]) => boolean): number =>
  TASKS.filter(holds).length;

const entryOf = (id: string): Entry => {
  const entry = ENTRIES.find((one) => one.id === id);
  if (entry === undefined) throw new Error(`expected the entry ${id}`);
  return entry;
};

describe('the sentences for a comparison of models', () => {
  it('[F02] can all be sent, and every expected answer can be given by a reply', () => {
    expect(faultsOf(ENTRIES)).toEqual([]);
  });

  it('[F02] are no more than a run may cost', () => {
    expect(ENTRIES.length).toBeLessThanOrEqual(MOST_ENTRIES);
  });

  it('[F02] hold three plain sentences that a call has to answer, word for word', () => {
    const expected = (utterance: string) =>
      ENTRIES.filter((entry) => entry.utterance === utterance).map((entry) => entry.expected);
    expect(expected('help')).toEqual([{ kind: 'help' }]);
    expect(expected('is there any discount on any item')).toEqual([
      { kind: 'query', field: 'discount' },
    ]);
    expect(expected('list the items in the bag')).toEqual([
      { kind: 'questions', questions: [{ ask: 'line', of: 'all', refs: [], number: 0 }] },
    ]);
  });

  it.each(OPEN_ASKS)('[F02] ask for "%s" in at least two wordings', (ask) => {
    expect(
      count(({ questions }) => questions.some((question) => question.ask === ask)),
    ).toBeGreaterThanOrEqual(2);
  });

  it.each(QUESTION_SCOPES)('[F02] ask about "%s" items in at least two wordings', (scope) => {
    expect(
      count(({ questions }) => questions.some(({ of }) => of === scope)),
    ).toBeGreaterThanOrEqual(2);
  });

  it.each(REPLY_REQUESTS)('[F04] make the request "%s" in at least two wordings', (action) => {
    const drafts = (request: ReplyRequest) => request.items.length === 1 && request.do === action;
    expect(
      count(({ intent, requests }) => intent?.kind !== 'clarify' && requests.some(drafts)),
    ).toBeGreaterThanOrEqual(2);
  });

  it.each(CLARIFY_CHANGES)('[F04] make requests that lack their "%s"', (change) => {
    expect(
      count(({ intent }) => intent?.kind === 'clarify' && intent.change === change),
    ).toBeGreaterThanOrEqual(2);
  });

  it.each(READING_LEVELS)('[F03] set how much is read to "%s" in three wordings', (level) => {
    const set = count(({ intent }) => intent?.kind === 'reading' && intent.level === level);
    expect(set).toBeGreaterThanOrEqual(3);
  });

  it('[F03] that set how much is read are read so by the built-in rules too', () => {
    const settings = ENTRIES.filter(({ id }) => id.startsWith('reading-'));
    expect(settings).toHaveLength(9);
    for (const entry of settings) {
      expect(defaultFakeIntent(sentFor(entry).context), entry.utterance).toEqual(entry.expected);
    }
  });

  it('[F04] hold several tasks in one sentence, in every mixture', () => {
    const mixtures = {
      twoQuestions: count((t) => t.questions.length === 2 && t.requests.length === 0),
      threeQuestions: count((t) => t.questions.length === 3 && t.requests.length === 0),
      questionAndRequest: count((t) => t.questions.length > 0 && t.requests.length > 0),
      twoRequests: count((t) => t.questions.length === 0 && t.requests.length === 2),
    };
    for (const [mixture, sentences] of Object.entries(mixtures)) {
      expect(sentences, mixture).toBeGreaterThanOrEqual(2);
    }
  });

  it('[F02] name items of the store that are not on the bill, and items that nobody sells', () => {
    const ofStore = ({ items }: { readonly items: readonly string[] }) =>
      items.some((ref) => ref.startsWith('s'));
    expect(count(({ questions }) => questions.some(ofStore))).toBeGreaterThanOrEqual(2);
    expect(count(({ requests }) => requests.some(ofStore))).toBeGreaterThanOrEqual(1);
    const unknown = ({ ask, of, items }: ReplyQuestion) =>
      ask === 'onBill' && of === 'named' && items.length === 0;
    expect(count(({ questions }) => questions.some(unknown))).toBeGreaterThanOrEqual(2);
  });

  it('[F04] a report and a negation are there, and make no request', () => {
    for (const start of ['report-', 'negation-']) {
      const told = TASKS.filter(({ id }) => id.startsWith(start));
      expect(told.filter(({ requests }) => requests.length === 0).length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('a damaged list is noticed', () => {
  const sum = entryOf('sum-rice-and-tea');
  const asks = (question: Readonly<Record<string, unknown>>): unknown => ({
    kind: 'questions',
    questions: [{ ask: 'sum', of: 'named', refs: ['RIC', 'TEA'], number: 0, ...question }],
  });

  it('[F02] the entry that is damaged below is sound', () => {
    expect(sum.expected).toEqual(asks({}));
    expect(faultsOf([sum])).toEqual([]);
  });

  it.each<readonly [string, Partial<Entry>, string]>([
    ['an item no store has', { expected: asks({ refs: ['RIC', 'MLK'] }) }, 'not in the catalog'],
    ['an unknown candidate', { candidates: ['RIC', 'MLK'] }, 'not in the catalog'],
    ['an unknown ask', { expected: asks({ ask: 'price' }) }, 'no intent'],
    ['an unknown scope', { expected: asks({ of: 'some' }) }, 'no intent'],
    ['items beside a scope', { expected: asks({ of: 'all' }) }, 'no intent'],
    ['a number where none belongs', { expected: asks({ number: 2 }) }, 'no intent'],
    ['a missing property', { expected: { kind: 'questions' } }, 'no intent'],
    [
      'a total of the discounted items, which a reply cannot ask for',
      { expected: asks({ ask: 'total', of: 'discounted', refs: [] }) },
      'no reply form',
    ],
    [
      'one fact written as an open question',
      { expected: asks({ ask: 'size', refs: ['RIC'] }) },
      'no reply form',
    ],
    ['a price of no item', { expected: { kind: 'query', field: 'size' } }, 'not be accepted'],
    ['an alternative without a reason', { alsoAccepted: [{ kind: 'help' }] }, 'no reason'],
    ['an alternative that is the answer', { alsoAccepted: [asks({})], note: 'Why.' }, 'twice'],
  ])('[F02] %s', (_damage, change, fault) => {
    const faults = faultsOf([{ ...sum, ...change }]);
    expect(faults).not.toEqual([]);
    expect(faults.join('\n')).toContain(fault);
  });

  it('[F02] an id used twice', () => {
    expect(faultsOf([sum, sum])).toEqual([`${sum.id}: the id is used twice`]);
  });
});
