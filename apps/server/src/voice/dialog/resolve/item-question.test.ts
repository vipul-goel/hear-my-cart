import type { Intent, IntentRequest, RequestTopic } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/index.js';
import type { Resolution } from '../types.js';
import {
  BOTH_COFFEES,
  UNUSABLE,
  askingAbout,
  checkEveryHarness,
  harness,
  removal,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * A question that the model's reply proposes as a request to ask the cashier a question about an item
 * (docs/FEATURES.md, F02 and F04; docs/TEST_PLAN.md, T04 and T06). Words that are only a question are
 * answered as one. Two limits hold in every doubt: no wish for the cashier's help is lost, and no
 * question is answered about another item than the proposed one.
 *
 * Each call is on the sample basket, where the only coffee is instant coffee, or on the same basket
 * with filter coffee beside it. The reply is always the test's.
 */

checkEveryHarness();

const INSTANT = 'Instant coffee';
const FILTER = 'Filter coffee';
const TEA = 'Tea';
const BREAD = 'Bread';
const SKU: Readonly<Record<string, string>> = {
  [INSTANT]: 'COF-I',
  [FILTER]: 'COF-F',
  [TEA]: 'TEA',
  [BREAD]: 'BRD',
  Rice: 'RIC',
};
const skuOf = (label: string): string => SKU[label] ?? '';

/** The reference of an item, on the bill or off it. */
function anyRef(context: IntentContext, label: string): string {
  const found = [...context.candidates, ...(context.storeItems ?? [])].find((candidate) =>
    candidate.label.toLowerCase().startsWith(label.toLowerCase()),
  );
  if (found === undefined) throw new Error('expected that item in the context');
  return found.ref;
}
const topicAbout = (
  context: IntentContext,
  topic: RequestTopic,
  label?: string,
): Extract<IntentRequest, { kind: 'topicDraft' }> => ({
  kind: 'topicDraft',
  topic,
  ...(label === undefined ? {} : { ref: anyRef(context, label) }),
});
const proposing =
  (topic: RequestTopic, label?: string): Answer =>
  (context) =>
    topicAbout(context, topic, label);
const itemQuestion = (label?: string): Answer => proposing('itemQuestion', label);

type Ask = Extract<Intent, { kind: 'questions' }>['questions'][number]['ask'];
/** A question of a reply: what it asks, and its item. */
type Asked = readonly [ask: Ask, label?: string];
type Request = (context: IntentContext) => IntentRequest;
const question =
  (label?: string): Request =>
  (context) =>
    topicAbout(context, 'itemQuestion', label);
const removing =
  (label: string): Request =>
  (context) => ({ kind: 'removeDraft', ref: anyRef(context, label) });

const questionsOf = (
  context: IntentContext,
  asked: readonly Asked[],
): Extract<Intent, { kind: 'questions' }>['questions'] =>
  asked.map(([ask, label]) => ({
    ask,
    of: label === undefined ? 'all' : 'named',
    refs: label === undefined ? [] : [anyRef(context, label)],
    number: 0,
  }));
/** A reply of questions alone. */
const asking =
  (asked: readonly Asked[]): Answer =>
  (context) => ({ kind: 'questions', questions: questionsOf(context, asked) });
/** A reply of several tasks. */
const several =
  (requests: readonly Request[], asked: readonly Asked[] = []): Answer =>
  (context) => ({
    kind: 'several',
    requests: requests.map((make) => make(context)),
    questions: questionsOf(context, asked),
  });

/*
 * What the call was about before: nothing, one item, or a question of its own that waits, for a change
 * (`waiting`) or for an answer (`asked`).
 */
type Before = 'nothing' | 'coffee' | 'tea' | 'waiting' | 'asked';
async function callAfter(before: Before): Promise<Harness> {
  const h = harness(before === 'waiting' || before === 'asked' ? { lines: BOTH_COFFEES } : {});
  if (before === 'coffee' || before === 'tea') {
    h.answer(askingAbout(before === 'tea' ? TEA : INSTANT, 'linePrice'));
    await h.say(`How much is the ${before}?`);
  }
  if (before === 'waiting') {
    h.answer(removal(INSTANT));
    expect(await h.say('Remove coffee.')).toEqual(whichItem([h.item('COF-I'), h.item('COF-F')]));
  }
  if (before === 'asked') {
    h.answer(askingAbout(INSTANT, 'linePrice'));
    expect(await h.say('How much is the coffee?')).toEqual(
      whichItem([h.item('COF-I'), h.item('COF-F')]),
    );
  }
  return h;
}

const quantityOf = (h: Harness, label: string): Resolution => ({
  kind: 'query',
  question: { field: 'quantity', lineId: h.lineOf(skuOf(label)) },
});
const keyOf = (h: Harness, label: string): { sku: string; variant: string } => {
  const { sku, variant } = h.item(skuOf(label));
  return { sku, variant };
};
/** The question that the data cannot answer, about this item or none. */
const withoutData = (h: Harness, label?: string): Resolution => ({
  kind: 'questions',
  questions: [
    {
      ask: 'noData',
      of: 'named',
      items: label === undefined ? [] : [keyOf(h, label)],
      number: 0,
    },
  ],
  more: false,
});
const whichOf = (h: Harness, ...labels: string[]): Resolution =>
  whichItem(labels.map((label) => h.item(skuOf(label))));
const raised = (h: Harness, label?: string, topic: RequestTopic = 'itemQuestion'): Resolution =>
  ({
    kind: 'cashier',
    asked: {
      kind: 'topic',
      topic: { topic, lineId: label === undefined ? null : h.lineOf(skuOf(label)) },
    },
  }) as Resolution;

/** Says the words once on a call of their own. */
async function outcomeOf(
  words: string,
  answer: Answer,
  before: Before = 'nothing',
): Promise<{ readonly h: Harness; readonly resolution: Resolution }> {
  const h = await callAfter(before);
  h.answer(answer);
  return { h, resolution: await h.say(words) };
}

describe('[F04] a plain question is not a request to ask the cashier', () => {
  it('[T04] "Why two?" after the instant coffee gets its quantity', async () => {
    const h = harness();
    h.answer((context) => ({ kind: 'query', field: 'quantity', ref: anyRef(context, 'Instant') }));
    await h.say('How many instant coffees are there?');
    h.answer(itemQuestion('Instant'));
    expect(await h.say('Why two?')).toEqual({
      kind: 'query',
      question: { field: 'quantity', lineId: h.lineOf('COF-I') },
    });
  });

  it.each([
    'Why two?',
    'Why are there two coffees?',
    'Why does it say two packets?',
    'How many coffees?',
    'How come there are two?',
    'How come there are two coffees?',
    'Why so many coffees?',
    'How many are there?',
    'How many of them?',
    'How many coffees do I have on my bill?',
    'How many packets of coffee did you scan?',
    'Why is the coffee there twice?',
    'Why was the coffee scanned two times?',
    'Are there two coffees?',
    'Hello, why two, please?',
    'Sorry, why two coffees?',
    'The coffee, why two?',
    'The coffee. How many?',
    'Tell me why there are two coffees.',
    'Can you please tell me why there are two?',
    'Do you know why there are two coffees?',
  ])(
    '[T04] how many, or why so many, gets the quantity of the proposed item: "%s"',
    async (words) => {
      const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT), 'coffee');
      expect(resolution).toEqual(quantityOf(h, INSTANT));
    },
  );

  it.each([
    'Is the tea strong?',
    'Why is the tea so expensive?',
    'What is in the tea?',
    'The tea, is it strong?',
    'Is it strong, the tea?',
    'Hello, is the tea strong? Thank you.',
    'How many grams are in the tea?',
    'How many boxes are in the tea?',
    'How many days does the tea last?',
    'How many teas do you have?',
    'Why is the tea 80?',
    'Can you tell me if the tea is strong?',
    'Do you know if the tea is fresh?',
  ])('[T04] any other question is one that the data cannot answer: "%s"', async (words) => {
    for (const before of ['nothing', 'coffee', 'tea'] as const) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(TEA), before);
      expect(resolution, before).toEqual(withoutData(h, TEA));
    }
  });

  it('[T04] it is about the proposed item only when the words bear that out, like every question without data', async () => {
    for (const [words, label, before, about] of [
      ['Is the tea strong?', INSTANT, 'coffee', undefined],
      ['Is the tea strong?', undefined, 'tea', undefined],
      ['Is this fresh?', TEA, 'tea', TEA],
      ['Is this fresh?', TEA, 'coffee', undefined],
      ['Is the filter coffee strong?', FILTER, 'nothing', FILTER],
    ] as const) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
      expect(resolution, `${words} (${String(label)})`).toEqual(withoutData(h, about));
    }
  });

  it('[T04] no number is told of an item that neither the words nor the call bear out: the call asks which', async () => {
    for (const [words, label, before, offered] of [
      // Nothing was spoken of, or something else, or the reply gives no item.
      ['Why two?', INSTANT, 'nothing', []],
      ['Why two?', INSTANT, 'tea', []],
      ['Why two?', TEA, 'coffee', []],
      ['Why two?', undefined, 'coffee', []],
      // The words name another item than the reply.
      ['Why are there two coffees?', TEA, 'tea', [INSTANT]],
      ['How many coffees?', undefined, 'coffee', [INSTANT]],
      ['Why does it say two packets?', TEA, 'tea', [INSTANT]],
      ['How many boxes?', INSTANT, 'coffee', [TEA]],
      ['How many filter coffees?', INSTANT, 'coffee', [FILTER]],
      ['Why two coffees?', FILTER, 'nothing', [INSTANT]],
    ] as const) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
      expect(resolution, `${words} (${String(label)})`).toEqual(whichOf(h, ...offered));
    }
  });

  it.each([
    'Why does it say two?',
    'Why does this say two?',
    'Why does that say two?',
    'Why are these two?',
    'Why are there two of these?',
    'Why are there two of those?',
    'Why are there two of them?',
    'How many of them are there?',
  ])(
    '[T04] a word that only points at an item bears out none for a number: "%s"',
    async (words) => {
      for (const label of [TEA, INSTANT, BREAD, undefined]) {
        const first = await outcomeOf(words, itemQuestion(label));
        expect(first.resolution, `first, ${String(label)}`).toEqual(whichOf(first.h));
        const other = await outcomeOf(words, itemQuestion(label), 'tea');
        expect(other.resolution, `after the tea, ${String(label)}`).toEqual(
          label === TEA ? quantityOf(other.h, TEA) : whichOf(other.h),
        );
      }
    },
  );

  it('[T04] what the data cannot answer keeps its item: "Is this fresh?" as the first words is about the proposed one', async () => {
    for (const words of ['Is this fresh?', 'Is it strong?', 'When do these expire?']) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(TEA));
      expect(resolution, words).toEqual(withoutData(h, TEA));
    }
  });

  it.each(['How many coffees did I buy?', 'Why is the coffee billed twice?'])(
    '[T04] everyday words for how many get the quantity of the item they name: "%s"',
    async (words) => {
      for (const before of ['nothing', 'tea'] as const) {
        const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT), before);
        expect(resolution, before).toEqual(quantityOf(h, INSTANT));
        const other = await outcomeOf(words, itemQuestion(TEA), before);
        expect(other.resolution, before).toEqual(whichOf(other.h, INSTANT));
      }
    },
  );
  it.each([
    'Why am I charged for two coffees?',
    'Why am I charged for the two coffees?',
    'Why was I billed for two coffees?',
    'How many coffees am I charged for?',
  ])('[T04] so do words of charging with the number of items charged for: "%s"', async (words) => {
    const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT));
    expect(resolution).toEqual(quantityOf(h, INSTANT));
  });
  it.each(['Why am I being charged for two?', 'Why is it showing two?'])(
    '[T04] and of the item spoken of before, when they name none: "%s"',
    async (words) => {
      const after = await outcomeOf(words, itemQuestion(INSTANT), 'coffee');
      expect(after.resolution).toEqual(quantityOf(after.h, INSTANT));
      const first = await outcomeOf(words, itemQuestion(INSTANT));
      expect(first.resolution).toEqual(whichOf(first.h));
    },
  );

  it.each([
    ['Why is the tea charged at eighty?', TEA],
    ['Why is the tea charged eighty?', TEA],
    ['Why is the tea billed eighty?', TEA],
    ['Why is the tea billed for eighty?', TEA],
    ['Why am I charged eighty for the tea?', TEA],
    ['Why am I billed eighty for the tea?', TEA],
    ['Why am I charged for the tea at eighty?', TEA],
    ['Why is the tea billed double?', TEA],
    ['Why is the tea billed twelve?', TEA],
    ['Why is the tea billed for two?', TEA],
    ['Why am I billed two for the tea?', TEA],
    ['Why are there two coffees for me?', INSTANT],
    ['How much was I charged for the coffee?', INSTANT],
    ['Why was I charged for the coffee?', INSTANT],
    ['Why is the coffee billed two for one?', INSTANT],
    ['Why is there no discount on the two coffees I bought?', INSTANT],
    ['How many coffees can I buy?', INSTANT],
  ])(
    '[T04] a price, a discount or something else never becomes a count: "%s"',
    async (words, label) => {
      for (const before of ['nothing', 'coffee', 'tea'] as const) {
        const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
        expect(resolution, before).toEqual(withoutData(h, label));
      }
    },
  );

  it.each([
    'Am I charged for two coffees?',
    'Why is the coffee charged twice?',
    'How many coffees am I paying for?',
  ])('[T04] a known limit: some ways to ask how many get no count either: "%s"', async (words) => {
    for (const before of ['nothing', 'coffee', 'tea'] as const) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT), before);
      expect(resolution, before).toEqual(withoutData(h, INSTANT));
    }
  });

  it('[T04] a known limit: a report run on to the question, with "the one" for the item, is not told from it', async () => {
    for (const words of ['Why two I only bought the one', 'Why two I bought one of them']) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT), 'coffee');
      expect(resolution, words).toEqual(quantityOf(h, INSTANT));
    }
  });

  it('[T04] a number that may be rupees is none of items, unless it stands before the item', async () => {
    for (const words of ['Why is it showing eighty?', 'Why does it say eighty?']) {
      const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT), 'coffee');
      expect(resolution, words).toEqual(withoutData(h, INSTANT));
    }
    const { h, resolution } = await outcomeOf('Why twenty coffees?', itemQuestion(INSTANT));
    expect(resolution).toEqual(quantityOf(h, INSTANT));
  });

  it('[T04] a number of two words is one number, and still a question of how many', async () => {
    const { h, resolution } = await outcomeOf('Why twenty one coffees?', itemQuestion(INSTANT));
    expect(resolution).toEqual(quantityOf(h, INSTANT));
  });

  it.each(['How many of that one?', 'Why two of this one?', 'Why is this one there twice?'])(
    '[T04] a "one" that stands for the item is no second amount: "%s" gets the quantity',
    async (words) => {
      const { h, resolution } = await outcomeOf(words, itemQuestion(INSTANT), 'coffee');
      expect(resolution).toEqual(quantityOf(h, INSTANT));
    },
  );

  it.each([
    ['Why is the tea charged at one hundred sixty?', TEA],
    ['Why is the coffee billed at two hundred eighty?', INSTANT],
  ])(
    '[T04] nor does a price that is too high to be read as a number of items: "%s"',
    async (words, label) => {
      for (const before of ['nothing', 'coffee', 'tea'] as const) {
        const { resolution } = await outcomeOf(words, itemQuestion(label), before);
        expect(resolution, before).toEqual({ kind: 'refuse', reason: 'notAllHeard', item: null });
      }
    },
  );

  it('[T04] words that fit two items on the bill are asked about, as any question of how many', async () => {
    for (const label of [INSTANT, FILTER, TEA, undefined]) {
      const h = harness({ lines: BOTH_COFFEES });
      h.answer(itemQuestion(label));
      expect(await h.say('Why are there two coffees?')).toEqual(whichOf(h, INSTANT, FILTER));
    }
    const h = harness({ lines: BOTH_COFFEES });
    h.answer(itemQuestion(FILTER));
    expect(await h.say('Why two filter coffees?')).toEqual(quantityOf(h, FILTER));
  });

  it('[T04] an item of the store that is not on the bill: the question is about that item', async () => {
    const { h, resolution } = await outcomeOf('How many filter coffees?', itemQuestion(FILTER));
    expect(resolution).toEqual({
      kind: 'questions',
      questions: [{ ask: 'quantity', of: 'named', items: [keyOf(h, FILTER)], number: 0 }],
      more: false,
    });
  });

  it('[T04] two questions in the words and one topic in the reply: no number stands for both', async () => {
    const { h, resolution } = await outcomeOf(
      'Why two coffees? Is it strong?',
      itemQuestion(INSTANT),
    );
    expect(resolution).toEqual(withoutData(h, INSTANT));
  });
});

/** Plain questions, each with the items on the bill that its words name. */
const PLAIN: readonly (readonly [string, readonly string[]])[] = [
  ['Why two?', []],
  ['How many are there?', []],
  ['How come there are two?', []],
  ['Why are there two coffees?', [INSTANT]],
  ['How many teas are there?', [TEA]],
  ['Why does it say two packets?', [INSTANT]],
  ['Why does it say two?', []],
  ['Why are there two of them?', []],
  ['Is the tea strong?', [TEA]],
  ['Is it fresh?', []],
  ['When does this expire?', []],
  ['Why is the bread so expensive?', [BREAD]],
  ['Are the bread and the tea fresh?', [BREAD, TEA]],
  ['Is the saffron good?', []],
  ['Please tell me if the rice is organic.', ['Rice']],
];
/** Words that hold a wish for somebody to be asked, or more than a question. */
const MORE_THAN_A_QUESTION: readonly string[] = [
  // They name a person who could be asked.
  'How many packets did the cashier scan?',
  'Does anybody know if the tea is strong?',
  'Can someone tell me if the tea is strong?',
  'Who can tell me about the coffee?',
  'Does the manager know why there are two?',
  'Would he know if it is fresh?',
  'Is the tea strong, and where is the staff?',
  'Can they tell me why there are two coffees?',
  'Do they know if the tea is strong?',
  // They ask to ask, tell, call, check or find out.
  'Can you ask if the tea is strong?',
  'Can you ask why there are two?',
  'Can I ask about the tea?',
  'Is the tea strong, ask him.',
  'Ask the cashier about the tea.',
  'Ask why there are two coffees.',
  'Can you tell them that there are two coffees?',
  'Could you find out if the tea is strong?',
  'Can you check if the tea is strong?',
  'Can you check why there are two?',
  'Could you see if it is fresh?',
  'How do I get help with the tea?',
  'Can you call and say why there are two?',
  // A report, a wish, a request or a negation, alone or beside a question.
  'I have a question about the tea.',
  'The tea is torn.',
  'I wonder if the tea is strong.',
  'I want to know if the tea is strong.',
  'I would like to know why there are two.',
  'Why two? I only took one.',
  'Is the tea strong? I do not like it strong.',
  'Is the bread fresh? I want a fresh one.',
  'Is the tea strong? A weaker tea, please.',
  'Why two? Just one.',
  'Is it fresh? Take a look at it.',
  'Why two? Not two.',
  'Something about the tea.',
  'The tea.',
  'This.',
];
const REPLIES: readonly (string | undefined)[] = [INSTANT, 'Rice', BREAD, TEA, FILTER, undefined];
const SITUATIONS: readonly Before[] = ['nothing', 'coffee', 'tea', 'waiting', 'asked'];
/** What was spoken of before, in each situation. */
const IN_MIND: Readonly<Record<Before, string | undefined>> = {
  nothing: undefined,
  coffee: INSTANT,
  tea: TEA,
  waiting: undefined,
  asked: undefined,
};

describe('[F04] in every doubt: no wish for the cashier is lost, and no answer is about another item', () => {
  it.each(PLAIN)(
    '[T04] "%s" is a question whatever item the reply gives, and its answer is about that item or none',
    async (words, named) => {
      for (const before of SITUATIONS) {
        for (const label of REPLIES) {
          const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
          const title = `${before}, ${String(label)}`;
          switch (resolution.kind) {
            case 'query':
              expect(resolution.question.field, title).toBe('quantity');
              // A fact is told of the proposed item alone, once the words or the call bear it out.
              expect(label, title).toBeDefined();
              expect(resolution, title).toEqual(quantityOf(h, label ?? ''));
              expect(
                named.includes(label ?? '') || named.length === 0,
                `${title}: the words name another item`,
              ).toBe(true);
              expect(
                named.length > 0 || IN_MIND[before] === label,
                `${title}: nothing bears the item out`,
              ).toBe(true);
              break;
            case 'questions': {
              const items = resolution.questions.flatMap((one) => one.items);
              expect(
                items.every(({ sku }) => label !== undefined && sku === skuOf(label)),
                `${title}: another item`,
              ).toBe(true);
              break;
            }
            case 'clarify':
              expect(resolution.question.kind, title).toBe('whichItem');
              break;
            case 'recover':
              // A second question back in a row is never asked (the call's own question waits).
              expect(['waiting', 'asked'], title).toContain(before);
              expect(resolution.reason, title).toBe('clarificationLimit');
              break;
            default:
              expect.fail(`${title}: ${resolution.kind}`);
          }
          expect(resolution, title).not.toHaveProperty('beside');
        }
      }
    },
  );

  it.each(MORE_THAN_A_QUESTION)(
    '[T04] "%s" stays what it was: the same as for the other topic that can be about an item',
    async (words) => {
      for (const before of SITUATIONS) {
        for (const label of REPLIES) {
          const { resolution } = await outcomeOf(words, itemQuestion(label), before);
          const other = await outcomeOf(words, proposing('itemReplacement', label), before);
          const renamed: unknown = JSON.parse(
            JSON.stringify(other.resolution).replaceAll('itemReplacement', 'itemQuestion'),
          );
          const title = `${before}, ${String(label)}`;
          expect(resolution, title).toEqual(renamed);
          expect(['query', 'questions'], title).not.toContain(resolution.kind);
        }
      }
    },
  );

  it.each([
    ['Can you ask if the tea is strong?', TEA],
    ['Can I ask about the tea?', TEA],
    ['I have a question about the tea.', TEA],
    ['Does anybody know if the tea is strong?', TEA],
    ['Could you find out if the tea is strong?', TEA],
    ['How many packets did the cashier scan?', undefined],
    ['Why two? I only took one.', undefined],
  ])('[T06] "%s" is read back as a request', async (words, about) => {
    const { h, resolution } = await outcomeOf(words, itemQuestion(TEA), 'coffee');
    expect(resolution).toEqual(raised(h, about));
  });

  it('[T06] a question in words that could be a report, a wish or an answer is read back as a request: a known limit', async () => {
    for (const [words, label, about] of [
      ['Tell me how many coffees there are.', INSTANT, INSTANT],
      ['I want to know if the tea is strong.', TEA, TEA],
      ['No, why two?', INSTANT, undefined],
    ] as const) {
      for (const before of ['nothing', 'coffee'] as const) {
        const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
        expect(resolution, `${words} (${before})`).toEqual(raised(h, about));
      }
    }
  });

  it('[T06] so is a question that holds a word for a person, or says "ask": known limits too', async () => {
    for (const [words, label] of [
      ['Is the tea good for kids?', TEA],
      ['Can I ask why there are two coffees?', INSTANT],
    ] as const) {
      for (const before of ['nothing', 'coffee'] as const) {
        const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
        expect(resolution, `${words} (${before})`).toEqual(raised(h, label));
      }
    }
  });

  it.each([
    'Why two I only bought one',
    'Why two coffees I bought one',
    'Why two I had one',
    'Why two coffees I have one',
    'Why two I put one',
    'Why two we added one',
    'How many I got one',
    'Why two it is one',
    'Why two there is one',
    'Why two it was one',
    'Why two just one',
  ])(
    '[T06] a question and another number, said in one run with no mark, get no count: "%s" gets the offer',
    async (words) => {
      const after = await outcomeOf(words, itemQuestion(INSTANT), 'coffee');
      expect(after.resolution).toEqual(withoutData(after.h, INSTANT));
      // Whatever was spoken of and whatever the reply gives: the offer, about that item or about none.
      for (const before of SITUATIONS) {
        for (const label of REPLIES) {
          const { h, resolution } = await outcomeOf(words, itemQuestion(label), before);
          const offers = [undefined, label].map((about) => withoutData(h, about));
          expect(offers, `${before}, ${String(label)}`).toContainEqual(resolution);
        }
      }
    },
  );

  it('[T04] words that were cut or had something taken out keep "I could not use all of what you said."', async () => {
    for (const [words] of PLAIN) {
      for (const said of [`${words}${' Um.'.repeat(80)}`, `${words} ${'4'.repeat(16)}.`]) {
        for (const before of ['nothing', 'coffee'] as const) {
          const { resolution } = await outcomeOf(said, itemQuestion(INSTANT), before);
          expect(resolution, said).toEqual({ kind: 'refuse', reason: 'notAllHeard', item: null });
        }
      }
    }
  });

  it('[T04] an answer that declines the question of the call still declines it', async () => {
    for (const words of [
      'No, why two?',
      'Never mind, why two?',
      'Never mind. Is the tea strong?',
      'Is the tea strong? Never mind.',
      'Neither, why two?',
      'Why is it neither?',
      'Is the coffee strong or is it neither?',
    ]) {
      const { resolution } = await outcomeOf(words, itemQuestion(INSTANT), 'waiting');
      expect(resolution, words).toEqual({ kind: 'refuse', reason: 'declined', item: null });
    }
  });

  it('[T04] the other topics stay topics for a question', async () => {
    for (const [words, topic] of [
      ['Do you take cards?', 'payment'],
      ['Can I pay by card?', 'payment'],
      ['Do you have oat milk?', 'itemNotInStore'],
      ['Can I get a bag?', 'bag'],
      ['Do you have bags?', 'bag'],
      ['Why two?', 'talk'],
      ['Can you wait?', 'wait'],
      ['Where is my receipt?', 'receipt'],
      ['How do I pack this?', 'packingHelp'],
      ['Is there a fresher one?', 'itemReplacement'],
    ] as const) {
      const { h, resolution } = await outcomeOf(words, proposing(topic));
      expect(resolution, words).toEqual(raised(h, undefined, topic));
    }
  });
});

describe('[F04] a question proposed as a topic in a sentence of several tasks', () => {
  /** The questions that are answered, in order: what each asks, and the items it is about. */
  const answered = (resolution: Resolution): unknown => {
    const questions =
      resolution.kind === 'questions'
        ? resolution.questions
        : 'beside' in resolution
          ? resolution.beside?.questions
          : undefined;
    return questions?.map(({ ask, items, unclear }) => [
      ask,
      ...items.map(({ sku }) => sku),
      ...(unclear === true ? ['unclear'] : []),
    ]);
  };

  it.each<readonly [string, Answer, readonly (readonly string[])[]]>([
    [
      'Why two coffees, and is the tea strong?',
      several([question(INSTANT), question(TEA)]),
      [
        ['quantity', 'COF-I'],
        ['noData', 'TEA'],
      ],
    ],
    [
      'Is the tea strong, and why two coffees?',
      several([question(INSTANT), question(TEA)]),
      [
        ['noData', 'TEA'],
        ['quantity', 'COF-I'],
      ],
    ],
    [
      'Why two coffees, and how much is the tea?',
      several([question(INSTANT)], [['linePrice', TEA]]),
      [
        ['quantity', 'COF-I'],
        ['linePrice', 'TEA'],
      ],
    ],
    [
      'How much is the tea, why two coffees, and what size is the bread?',
      several(
        [question(INSTANT)],
        [
          ['linePrice', TEA],
          ['size', BREAD],
        ],
      ),
      [
        ['linePrice', 'TEA'],
        ['quantity', 'COF-I'],
        ['size', 'BRD'],
      ],
    ],
    [
      'Why two coffees, and what is the total?',
      several([question(INSTANT)], [['total']]),
      [['quantity', 'COF-I'], ['total']],
    ],
    [
      'What is the total, and why two coffees?',
      several([question(INSTANT)], [['total']]),
      [['total'], ['quantity', 'COF-I']],
    ],
  ])(
    '[T04] "%s" is answered question by question, in the order asked',
    async (words, answer, asks) => {
      const { resolution } = await outcomeOf(words, answer);
      expect(resolution.kind).toBe('questions');
      expect(answered(resolution)).toEqual(asks);
    },
  );

  it('[T04] one that the words do not bear out is about no item, and never about another', async () => {
    for (const [words, answer, asks] of [
      [
        'Why two coffees, and what is the total?',
        several([question(TEA)], [['total']]),
        [['quantity', 'unclear'], ['total']],
      ],
      [
        'Why two, and how much is the tea?',
        several([question(INSTANT)], [['linePrice', TEA]]),
        [
          ['quantity', 'unclear'],
          ['linePrice', 'TEA'],
        ],
      ],
      [
        'Why two, and what is the total?',
        several([question()], [['total']]),
        [['quantity', 'unclear'], ['total']],
      ],
    ] as const) {
      const { resolution } = await outcomeOf(words, answer, 'tea');
      expect(answered(resolution), words).toEqual(asks);
    }
  });

  const NOT_SURE_HOW_MANY = ['quantity', 'unclear'];
  const NOT_SURE = ['noData', 'unclear'];
  const PRICE = ['linePrice', 'TEA'];
  it.each<
    readonly [
      words: string,
      beside: readonly Asked[],
      replies: readonly (readonly [string | undefined, readonly (readonly string[])[]])[],
    ]
  >([
    [
      'What is my total, and why are there two coffees?',
      [['total']],
      [
        [TEA, [['total'], NOT_SURE_HOW_MANY]],
        [BREAD, [['total'], NOT_SURE_HOW_MANY]],
        [undefined, [['total'], NOT_SURE_HOW_MANY]],
        [INSTANT, [['total'], ['quantity', 'COF-I']]],
      ],
    ],
    [
      'Why are there two coffees, and what is my total?',
      [['total']],
      [
        [TEA, [NOT_SURE_HOW_MANY, ['total']]],
        [BREAD, [NOT_SURE_HOW_MANY, ['total']]],
        [undefined, [NOT_SURE_HOW_MANY, ['total']]],
        [INSTANT, [['quantity', 'COF-I'], ['total']]],
      ],
    ],
    [
      'Is the tea strong, and what is the total?',
      [['total']],
      [
        [BREAD, [NOT_SURE, ['total']]],
        [undefined, [NOT_SURE, ['total']]],
        [TEA, [['noData', 'TEA'], ['total']]],
      ],
    ],
    [
      'What is the total, and is the tea strong?',
      [['total']],
      [
        [BREAD, [['total'], NOT_SURE]],
        [undefined, [['total'], NOT_SURE]],
        [TEA, [['total'], ['noData', 'TEA']]],
      ],
    ],
    [
      'Is it strong, and how much is the tea?',
      [['linePrice', TEA]],
      [
        [BREAD, [NOT_SURE, PRICE]],
        [undefined, [NOT_SURE, PRICE]],
        [TEA, [['noData', 'TEA'], PRICE]],
      ],
    ],
    [
      'How much is the tea, and is it strong?',
      [['linePrice', TEA]],
      [
        [BREAD, [PRICE, NOT_SURE]],
        [undefined, [PRICE, NOT_SURE]],
        [TEA, [PRICE, ['noData', 'TEA']]],
      ],
    ],
    [
      'Is the tea strong, and how much is it?',
      [['linePrice', TEA]],
      [
        [BREAD, [NOT_SURE, PRICE]],
        [undefined, [NOT_SURE, PRICE]],
        [TEA, [['noData', 'TEA'], PRICE]],
      ],
    ],
    [
      'How much is it, and is the tea strong?',
      [['linePrice', TEA]],
      [
        [BREAD, [PRICE, NOT_SURE]],
        [undefined, [PRICE, NOT_SURE]],
        [TEA, [PRICE, ['noData', 'TEA']]],
      ],
    ],
    [
      'Is it strong, and how many teas are there?',
      [['quantity', TEA]],
      [
        [BREAD, [NOT_SURE, ['quantity', 'TEA']]],
        [undefined, [NOT_SURE, ['quantity', 'TEA']]],
        [
          TEA,
          [
            ['noData', 'TEA'],
            ['quantity', 'TEA'],
          ],
        ],
      ],
    ],
  ])(
    '[T04] "%s": the topic is the question that the rest of the reply does not answer, in its place',
    async (words, beside, replies) => {
      for (const [label, asks] of replies) {
        const { resolution } = await outcomeOf(words, several([question(label)], beside));
        expect(resolution.kind, String(label)).toBe('questions');
        expect(answered(resolution), String(label)).toEqual(asks);
      }
    },
  );

  it('[T04] "why two" beside a question about the tea is about the coffee of before only until the tea is named', async () => {
    for (const [label, first, second] of [
      [INSTANT, ['quantity', 'COF-I'], NOT_SURE_HOW_MANY],
      [BREAD, NOT_SURE_HOW_MANY, NOT_SURE_HOW_MANY],
      [undefined, NOT_SURE_HOW_MANY, NOT_SURE_HOW_MANY],
    ] as const) {
      for (const topics of [
        [question(TEA), question(label)],
        [question(label), question(TEA)],
      ]) {
        const before = await outcomeOf(
          'Why two, and is the tea strong?',
          several(topics),
          'coffee',
        );
        expect(answered(before.resolution), String(label)).toEqual([first, ['noData', 'TEA']]);
        // Here "two" may be the tea, and the reply says something else.
        const after = await outcomeOf('Is the tea strong, and why two?', several(topics), 'coffee');
        expect(answered(after.resolution), String(label)).toEqual([['noData', 'TEA'], second]);
      }
    }
  });

  it('[T04] beside another question too, a word that only points at an item bears out none for a number', async () => {
    for (const label of [TEA, INSTANT, undefined]) {
      const topic = several([question(label)], [['total']]);
      const last = await outcomeOf('What is the total, and why does it say two?', topic);
      expect(answered(last.resolution), String(label)).toEqual([['total'], NOT_SURE_HOW_MANY]);
      const first = await outcomeOf('Why does it say two, and what is the total?', topic);
      expect(answered(first.resolution), String(label)).toEqual([NOT_SURE_HOW_MANY, ['total']]);
    }
  });

  it('[T04] of two topics, the one whose item a question names gets that question, and no other item its number', async () => {
    for (const [words, labels, asks] of [
      [
        'Why two coffees, and is the tea strong?',
        [BREAD, INSTANT],
        [['quantity', 'COF-I'], NOT_SURE],
      ],
      [
        'Is the tea strong, and why two coffees?',
        [TEA, TEA],
        [['noData', 'TEA'], NOT_SURE_HOW_MANY],
      ],
      [
        'Why two coffees, and is the tea strong?',
        [TEA, TEA],
        [NOT_SURE_HOW_MANY, ['noData', 'TEA']],
      ],
    ] as const) {
      const { resolution } = await outcomeOf(words, several(labels.map(question)));
      expect(answered(resolution), words).toEqual(asks);
    }
  });

  it('[T04] one question of the words with two answers keeps them before the question after it', async () => {
    const { resolution } = await outcomeOf(
      'What is the tea, and why two coffees?',
      several(
        [question(INSTANT)],
        [
          ['size', TEA],
          ['linePrice', TEA],
        ],
      ),
    );
    expect(answered(resolution)).toEqual([['size', 'TEA'], PRICE, ['quantity', 'COF-I']]);
  });

  it('[T04] words that another question of the reply answers are not answered a second time for the topic', async () => {
    for (const [words, beside] of [
      ['Why two coffees?', ['quantity', INSTANT]],
      ['How many teas are there?', ['quantity', TEA]],
      ['What is the total?', ['total']],
      ['How much is the tea?', ['linePrice', TEA]],
    ] as const) {
      const alone = await outcomeOf(words, asking([beside]));
      for (const label of [INSTANT, TEA, BREAD, undefined]) {
        const { resolution } = await outcomeOf(words, several([question(label)], [beside]));
        expect(resolution, `${words} (${String(label)})`).toEqual(alone.resolution);
      }
    }
  });

  it('[T04] the same topic twice in the reply is one question, which stands alone', async () => {
    const why = await outcomeOf(
      'Why two?',
      several([question(INSTANT), question(INSTANT)]),
      'coffee',
    );
    expect(why.resolution).toEqual(quantityOf(why.h, INSTANT));
    const twice = several([question(TEA), question(TEA)]);
    const strong = await outcomeOf('Is the tea strong, and is it fresh?', twice);
    expect(strong.resolution).toEqual(withoutData(strong.h, TEA));
  });

  it('[T04] words that are only a question and a reply with a change too: the question is answered, and nothing is changed', async () => {
    const reply = several([removing(INSTANT), question(INSTANT)]);
    const { resolution } = await outcomeOf('Why two coffees?', reply);
    expect(resolution).toMatchObject({ kind: 'refuse', reason: 'notARequest' });
    expect(answered(resolution)).toEqual([['quantity', 'COF-I']]);
    expect(resolution).toMatchObject({ beside: { left: [] } });
  });

  it('[T04] beside a request of the words, a question that names its item is answered and not left to be asked again', async () => {
    for (const words of [
      'Remove the bread. Why are there two teas?',
      'Why are there two teas? Remove the bread.',
    ]) {
      for (const requests of [
        [removing(BREAD), question(TEA)],
        [question(TEA), removing(BREAD)],
      ]) {
        const { h, resolution } = await outcomeOf(words, several(requests));
        expect(resolution, words).toMatchObject({
          kind: 'change',
          change: { lineId: h.lineOf('BRD'), proposal: { kind: 'remove' } },
          beside: { left: [] },
        });
        expect(answered(resolution), words).toEqual([['quantity', 'TEA']]);
      }
    }
  });

  it('[T04] beside a request it stays a topic wherever that is not clear', async () => {
    const topicLeft = { what: 'cashier', topic: 'itemQuestion' };
    for (const [words, requests] of [
      // Somebody is to be asked.
      [
        'Remove the bread and ask the cashier if the tea is strong.',
        [removing(BREAD), question(TEA)],
      ],
      // The reply does not hold everything that the words ask for.
      ['Remove the bread and the rice. Is the tea strong?', [removing(BREAD), question(TEA)]],
      // The question names another item than the reply gives for it, beside another question.
      [
        'Remove the bread. Is the tea strong? Is the rice organic?',
        [removing(BREAD), question(INSTANT)],
      ],
    ] as const) {
      const { resolution } = await outcomeOf(words, several(requests));
      expect(resolution, words).toMatchObject({
        kind: 'change',
        beside: {
          questions: [],
          left: expect.arrayContaining([expect.objectContaining(topicLeft)]) as unknown,
        },
      });
    }
    // The request is not in the reply at all.
    const alone = await outcomeOf('Remove the tea. Is it strong?', itemQuestion(TEA));
    expect(alone.resolution).toEqual(raised(alone.h, TEA));
  });

  it('[T04] a known limit: beside "a bag", which this check takes for a bag of rice, the question is named as still to be asked', async () => {
    const bag: Request = (context) => topicAbout(context, 'bag');
    // The reply holds the bag first, as the words do.
    const { h, resolution } = await outcomeOf(
      'Can I get a bag, and why are there two coffees?',
      several([bag, question(INSTANT)]),
    );
    expect(resolution).toEqual({
      ...raised(h, undefined, 'bag'),
      beside: {
        questions: [],
        more: false,
        left: [{ what: 'cashier', item: h.item('COF-I'), topic: 'itemQuestion' }],
      },
    });
  });
});

describe('[F04] "remove coffee" as a removal of each coffee', () => {
  const both = (words: string, labels: readonly string[]): Promise<Resolution> => {
    const h = harness({ lines: BOTH_COFFEES });
    h.answer(several(labels.map(removing)));
    return h.say(words);
  };

  it.each([
    ['instant first', [INSTANT, FILTER]],
    ['filter first', [FILTER, INSTANT]],
  ])('[F04] asks which coffee, and names none as still to be asked: %s', async (_order, labels) => {
    const h = harness({ lines: BOTH_COFFEES });
    expect(await both('Remove coffee.', labels)).toEqual(whichOf(h, INSTANT, FILTER));
  });

  it.each([
    'Remove the coffee.',
    'Remove one of the coffees.',
    'Please take the coffee off.',
    "Remove the coffee, that's all.",
    'Remove coffee. I have both bags here.',
    'Remove the coffee, not both.',
    'Remove the coffee, one of the two.',
    'Remove the coffee. All good.',
  ])('[F04] so do other words for one coffee: "%s"', async (words) => {
    const h = harness({ lines: BOTH_COFFEES });
    for (const labels of [
      [INSTANT, FILTER],
      [FILTER, INSTANT],
    ]) {
      expect(await both(words, labels), labels.join()).toEqual(whichOf(h, INSTANT, FILTER));
    }
  });

  it.each([
    'Remove both coffees.',
    'Remove all the coffees.',
    'Remove all the coffee.',
    'Remove the coffees.',
    'Remove coffees.',
    'Remove the two coffees.',
    'Remove all coffee.',
    'Remove each coffee.',
    'Remove every coffee.',
    'The coffees, remove both.',
    // The words for more than one stand in a part of their own, which asks for nothing by itself.
    'Remove the coffee, both of them.',
    'Remove the coffee, all of them.',
    'Remove the coffee. Both.',
    'Remove the coffee, the two of them.',
  ])(
    '[F04] words for more than one coffee ask which goes first, and name the other as left to ask for: "%s"',
    async (words) => {
      const h = harness({ lines: BOTH_COFFEES });
      for (const [first, second] of [
        [INSTANT, FILTER],
        [FILTER, INSTANT],
      ] as const) {
        expect(await both(words, [first, second]), first).toEqual({
          ...whichOf(h, INSTANT, FILTER),
          beside: {
            questions: [],
            more: false,
            left: [{ what: 'remove', item: h.item(skuOf(second)) }],
          },
        });
      }
    },
  );

  it('[F04] a number that tells how many there are of one coffee is no word for both', async () => {
    const two =
      (label: string): Request =>
      (context) => ({ kind: 'quantityDraft', ref: anyRef(context, label), absoluteQuantity: 2 });
    for (const words of [
      'Make the coffee two instead of three.',
      'Reduce the coffee from three to two.',
    ]) {
      for (const labels of [
        [INSTANT, FILTER],
        [FILTER, INSTANT],
      ]) {
        const h = harness({ lines: BOTH_COFFEES });
        h.answer(several(labels.map(two)));
        expect(await h.say(words), `${words} (${labels.join()})`).toEqual(
          whichOf(h, INSTANT, FILTER),
        );
      }
    }
  });

  it('[F04] known limits: "after all" has the other coffee named too, and "the other coffee" has not', async () => {
    const h = harness({ lines: BOTH_COFFEES });
    expect(await both('I do not want the coffee after all.', [INSTANT, FILTER])).toMatchObject({
      ...whichOf(h, INSTANT, FILTER),
      beside: { left: [{ what: 'remove', item: { sku: 'COF-F' } }] },
    });
    expect(await both('Remove the coffee and the other coffee.', [INSTANT, FILTER])).toEqual(
      whichOf(h, INSTANT, FILTER),
    );
  });

  it('[F04] a change of its own for the other coffee is named, in both orders of the reply', async () => {
    expect(await both('Remove the coffee and the filter coffee.', [INSTANT, FILTER])).toMatchObject(
      { kind: 'change', beside: { left: [{ what: 'remove', item: { sku: 'COF-F' } }] } },
    );
    const one: Request = (context) => ({
      kind: 'quantityDraft',
      ref: anyRef(context, FILTER),
      absoluteQuantity: 1,
    });
    for (const [requests, left] of [
      [[removing(INSTANT), one], { what: 'quantity', item: { sku: 'COF-F' } }],
      [[one, removing(INSTANT)], { what: 'remove', item: { sku: 'COF-I' } }],
    ] as const) {
      const h = harness({ lines: BOTH_COFFEES });
      h.answer(several(requests));
      expect(await h.say('Remove coffee and make the filter coffee one.')).toMatchObject({
        beside: { left: [left] },
      });
    }
  });

  it('[F04] a request of its own for the other coffee is still named', async () => {
    const left = (what: string, sku: string): unknown => ({
      kind: 'change',
      change: { proposal: { kind: 'remove' } },
      beside: { questions: [], left: [{ what, item: { sku } }] },
    });
    expect(
      await both('Remove coffee and remove the filter coffee.', [INSTANT, FILTER]),
    ).toMatchObject(left('remove', 'COF-F') as object);

    const h = harness({ lines: BOTH_COFFEES });
    h.answer(
      several([
        removing(INSTANT),
        (context) => ({ kind: 'reviewDraft', ref: anyRef(context, FILTER), subject: 'price' }),
      ]),
    );
    expect(await h.say('Remove coffee, and check the price of the filter coffee.')).toMatchObject(
      left('price', 'COF-F') as object,
    );
  });

  it('[F04] another kind of request, and another item, are still named beside the question', async () => {
    const h = harness({ lines: BOTH_COFFEES });
    h.answer(several([removing(INSTANT), removing(FILTER), removing(TEA)]));
    expect(await h.say('Remove coffee and remove the tea.')).toEqual({
      ...whichItem([h.item('COF-I'), h.item('COF-F')]),
      beside: { questions: [], more: false, left: [{ what: 'remove', item: h.item('TEA') }] },
    });
  });

  it('[F04] the words that cannot be used stay that', async () => {
    const { resolution } = await outcomeOf('Ask the cashier about the tea.', itemQuestion('Rice'));
    expect(resolution).toEqual(UNUSABLE);
  });
});
