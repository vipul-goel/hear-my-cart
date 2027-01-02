import { REQUEST_TOPICS, type Intent, type IntentRequest } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../ai/index.js';
import type { Resolution } from '../types.js';
import { resolutionText } from './index.js';
import {
  CLARIFY,
  UNUSABLE,
  checkEveryHarness,
  harness,
  whichItem,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * A request is read back only as the reply of the model proposed it (docs/FEATURES.md, F04, acceptance
 * criteria 19 and 20; docs/TEST_PLAN.md, T04 and T06). An item of the store is added only when the
 * reply holds the addition of that very item, and then with the number of that proposal. A topic for
 * the cashier is about the item that the reply proposes for it, or about none. The caller's words can
 * refuse a proposal, lead to a question, and choose which line is said; they never make a request.
 *
 * The first two parts cross sentences, replies and situations and check every combination against what
 * the reply itself held. The others fix the exact lines.
 */

checkEveryHarness();

const SAY_AGAIN = "Sorry, I didn't catch that. Please say it again.";
/** The same prompt at the second failure in a row, and after that. */
const SAY_AGAIN_WITH_KEYS =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
const FEWER_WORDS = 'I could not use all of what you said. Please say it again in fewer words.';
const FEWER_WORDS_WITH_KEYS = `${FEWER_WORDS} Press the hash key for the keypad menu, or 0 for help.`;
const LIMIT_TO_ADD = 'A quantity to add must be from one to ninety-nine. Nothing was sent.';
const NOT_ON_BILL = 'Filter coffee is not on the bill.';
const NOT_ALL_HEARD: Resolution = { kind: 'refuse', reason: 'notAllHeard', item: null };

/** Tea and bread are on the bill; both coffees and the rice are only in the store's list. */
const NO_COFFEE = [
  { sku: 'TEA', quantity: 1 },
  { sku: 'BRD', quantity: 1 },
];

/* ------------------------------------------------------------------------------------------ *
 * Replies
 * ------------------------------------------------------------------------------------------ */

type Label = 'Instant' | 'Filter' | 'Rice' | 'Bread' | 'Tea';
const SKU: Readonly<Record<Label, string>> = {
  Instant: 'COF-I',
  Filter: 'COF-F',
  Rice: 'RIC',
  Bread: 'BRD',
  Tea: 'TEA',
};

const entriesOf = (context: IntentContext): IntentContext['candidates'] => [
  ...context.candidates,
  ...(context.storeItems ?? []),
];

/** The reference of an item by its label: a line on the bill, or an item of the store's list. */
function anyRef(context: IntentContext, label: Label): string {
  const found = entriesOf(context).find((entry) => entry.label.startsWith(label));
  if (found === undefined) throw new Error('expected that item in the context');
  return found.ref;
}

/** One reply, with what it is for the message of a failure. */
interface Reply {
  readonly how: string;
  readonly answer: Answer;
}
const reply = (how: string, answer: Answer): Reply => ({ how, answer });
const plainly = (how: string, intent: Intent | FakeIntentStep): Reply => reply(how, () => intent);

const adding = (label: Label, quantity: number): Reply =>
  reply(`add ${String(quantity)} ${label}`, (context) => ({
    kind: 'addDraft',
    ref: anyRef(context, label),
    quantity,
  }));
const settingTo = (label: Label, absoluteQuantity: number): Reply =>
  reply(`${label} to ${String(absoluteQuantity)}`, (context) => ({
    kind: 'quantityDraft',
    ref: anyRef(context, label),
    absoluteQuantity,
  }));
const changingBy = (label: Label, delta: number): Reply =>
  reply(`${label} by ${String(delta)}`, (context) => ({
    kind: 'relativeQuantityDraft',
    ref: anyRef(context, label),
    delta,
  }));
const removing = (label: Label): Reply =>
  reply(`remove ${label}`, (context) => ({ kind: 'removeDraft', ref: anyRef(context, label) }));
const checking = (label: Label, subject: 'price' | 'discount'): Reply =>
  reply(`check the ${subject} of ${label}`, (context) => ({
    kind: 'reviewDraft',
    ref: anyRef(context, label),
    subject,
  }));
const lacking = (change: 'item' | 'count' | 'range', label?: Label): Reply =>
  reply(`lacks ${change}${label === undefined ? '' : ` of ${label}`}`, (context) => ({
    kind: 'clarify',
    change,
    ...(label === undefined ? {} : { ref: anyRef(context, label) }),
  }));
type Topic = (typeof REQUEST_TOPICS)[number];
const topic = (name: Topic, label?: Label): Reply =>
  reply(`${name}${label === undefined ? '' : ` of ${label}`}`, (context) => ({
    kind: 'topicDraft',
    topic: name,
    ...(label === undefined ? {} : { ref: anyRef(context, label) }),
  }));
const watching = (label: Label): Reply =>
  reply(`watch ${label}`, (context) => ({ kind: 'watch', ref: anyRef(context, label) }));
const asking = (ask: 'onBill' | 'unitPrice', label: Label): Reply =>
  reply(`ask ${ask} of ${label}`, (context) => ({
    kind: 'questions',
    questions: [{ ask, of: 'named', refs: [anyRef(context, label)], number: 0 }],
  }));

const TOTAL = { ask: 'total', of: 'all', refs: [], number: 0 } as const;
const PLAIN = plainly('a plain clarification', CLARIFY);
const UNSUPPORTED = plainly('cannot help', { kind: 'unsupported' });
const NONSENSE = plainly('nonsense', { kind: 'nonsense' });
const FINISH = plainly('finish', { kind: 'finish' });
const ASKS_TOTAL = plainly('ask the total', { kind: 'query', field: 'total' });

const requestsIn = (replies: readonly Reply[], context: IntentContext): IntentRequest[] =>
  replies.map(({ answer }) => answer(context) as IntentRequest);
/** One reply that holds these requests, in this order. */
const several = (...replies: readonly Reply[]): Reply =>
  reply(`[${replies.map(({ how }) => how).join(', ')}]`, (context) => ({
    kind: 'several',
    questions: [],
    requests: requestsIn(replies, context),
  }));
const withTotal = (one: Reply): Reply =>
  reply(`[ask the total, ${one.how}]`, (context) => ({
    kind: 'several',
    questions: [{ ...TOTAL, refs: [] }],
    requests: requestsIn([one], context),
  }));

/** Every form of a single request that is no addition of `item`. */
const otherRequests = (item: Label, other: Label): readonly Reply[] => [
  ...[0, 1, 2, 5].map((quantity) => settingTo(item, quantity)),
  ...[-1, 1, 2].map((delta) => changingBy(item, delta)),
  removing(item),
  checking(item, 'price'),
  checking(item, 'discount'),
  ...[lacking('item'), lacking('count'), lacking('count', item)],
  ...[lacking('range'), lacking('range', item)],
  ...[topic('bag'), topic('itemQuestion'), topic('itemQuestion', item)],
  topic('itemReplacement', 'Tea'),
  adding(other, 1),
  adding('Tea', 1),
  changingBy('Tea', 1),
  removing('Tea'),
];

/** Every form of reply without an addition of `item`: alone, and each request beside another one. */
function without(item: Label, other: Label): readonly Reply[] {
  const requests = otherRequests(item, other);
  return [
    ...requests,
    ...[PLAIN, UNSUPPORTED, NONSENSE, FINISH, ASKS_TOTAL],
    plainly('help', { kind: 'help' }),
    plainly('repeat', { kind: 'repeat' }),
    plainly('the reading', { kind: 'reading', level: 'totals' }),
    ...[watching(item), asking('unitPrice', item), asking('onBill', item)],
    plainly('no reply in time', { kind: 'failure', failure: 'timeout' }),
    plainly('an unusable reply', { kind: 'failure', failure: 'invalid' }),
    ...requests.flatMap((one) => [
      several(one, changingBy('Tea', 1)),
      several(removing('Tea'), one),
      several(one, topic('bag')),
      withTotal(one),
    ]),
  ];
}

/** Every form with an addition of `item`: alone, beside each other request, and beside another number. */
function withAddition(item: Label, other: Label): readonly Reply[] {
  return [
    ...[1, 2, 5].map((quantity) => adding(item, quantity)),
    ...otherRequests(item, other).flatMap((one) => [
      several(adding(item, 1), one),
      several(one, adding(item, 1)),
    ]),
    several(settingTo(item, 1), adding(item, 5)),
    several(settingTo(item, 2), adding(item, 5)),
    several(adding(item, 5), changingBy(item, 1)),
    several(lacking('item'), adding(item, 2)),
    withTotal(adding(item, 1)),
  ];
}

/* ------------------------------------------------------------------------------------------ *
 * What the reply held, and what came of it
 * ------------------------------------------------------------------------------------------ */

/** A request that a reply held, with the item it refers to. */
interface Proposed {
  readonly request: IntentRequest;
  readonly sku: string | null;
}

/** Says the words with this reply, and gives what came and every request that the reply held. */
async function saysWith(
  h: Harness,
  words: string,
  { answer }: Reply,
): Promise<{ readonly came: Resolution; readonly proposed: readonly Proposed[] }> {
  let proposed: readonly Proposed[] = [];
  h.answer((context) => {
    const given = answer(context);
    const skuOf = (ref: string | undefined): string | null => {
      const label = entriesOf(context).find((entry) => entry.ref === ref)?.label;
      const known = Object.entries(SKU).find(([name]) => label?.startsWith(name) === true);
      return known?.[1] ?? null;
    };
    const requests = given.kind === 'several' ? given.requests : [given as IntentRequest];
    proposed = requests.map((request) => ({
      request,
      sku: skuOf('ref' in request ? request.ref : undefined),
    }));
    return given;
  });
  return { came: await h.say(words), proposed };
}

const says = async (h: Harness, words: string, one: Reply): Promise<Resolution> =>
  (await saysWith(h, words, one)).came;

/** What the call says for it at the first failure in a row. */
const firstLine = (h: Harness, came: Resolution): string | null =>
  resolutionText(h.facades.query.view(), came, 'first');

/** The quantity that a proposal leaves of a line with `on` units, or the check it asks for. */
function leaves({ request }: Proposed, on: number): number | 'price' | 'discount' | null {
  switch (request.kind) {
    case 'removeDraft':
      return 0;
    case 'quantityDraft':
      return request.absoluteQuantity;
    case 'relativeQuantityDraft':
      return on + request.delta;
    case 'addDraft':
      return on + request.quantity;
    case 'reviewDraft':
      return request.subject;
    default:
      return null;
  }
}

/** What the change of a resolution leaves of its line. */
function leftBy(change: Extract<Resolution, { kind: 'change' }>['change']): number | string {
  const { proposal } = change;
  if (proposal.kind === 'remove') return 0;
  if (proposal.kind === 'setQuantity') return proposal.quantity;
  return proposal.kind === 'priceReview' ? 'price' : 'discount';
}

const leftOf = (resolution: Resolution): readonly { what: unknown; item: unknown }[] =>
  'beside' in resolution ? (resolution.beside?.left ?? []) : [];

/** What is read back that the reply did not propose, in words; null when there is nothing such. */
function notProposed(h: Harness, came: Resolution, proposed: readonly Proposed[]): string | null {
  const lineOf = (sku: string) => h.facades.register.line(sku);
  const isTopic = (name: string, sku: string): boolean =>
    proposed.some(
      (one) => one.request.kind === 'topicDraft' && one.request.topic === name && one.sku === sku,
    );
  if ('beside' in came) {
    for (const { what, item, topic: name } of came.beside?.left ?? []) {
      if (what === 'cashier' && item !== null && !isTopic(name ?? '', item.sku)) {
        return `names ${name ?? '?'} of ${item.sku} as left`;
      }
    }
  }
  if (came.kind === 'change') {
    const { lineId } = came.change;
    const held = proposed.some((one) => {
      const line = one.sku === null ? null : lineOf(one.sku);
      return line?.lineId === lineId && leaves(one, line.quantity) === leftBy(came.change);
    });
    return held ? null : `changes ${lineId} to ${String(leftBy(came.change))}`;
  }
  if (came.kind !== 'cashier') return null;
  const { asked } = came;
  if (asked.kind === 'addition') {
    const { sku } = asked.item;
    const held = proposed.some(
      ({ request, sku: of }) =>
        request.kind === 'addDraft' && of === sku && request.quantity === asked.quantity,
    );
    return held && lineOf(sku) === null ? null : `adds ${String(asked.quantity)} ${sku}`;
  }
  const { topic: name, lineId } = asked.topic;
  const own = proposed.filter(
    ({ request }) => request.kind === 'topicDraft' && request.topic === name,
  );
  const held = own.some(
    ({ sku }) => lineId === null || (sku !== null && lineOf(sku)?.lineId === lineId),
  );
  return held ? null : `raises ${name} of ${lineId ?? 'no line'}`;
}

/** The item of every topic that is read back or named as left, null for a topic without one. */
function topicItems(h: Harness, came: Resolution): readonly (string | null)[] {
  const left = 'beside' in came ? (came.beside?.left ?? []) : [];
  const named = left.flatMap(({ what, item }) => (what === 'cashier' ? [item?.sku ?? null] : []));
  if (came.kind !== 'cashier' || came.asked.kind !== 'topic') return named;
  const { lineId } = came.asked.topic;
  if (lineId === null) return [null, ...named];
  const sku = Object.values(SKU).find((one) => h.facades.register.line(one)?.lineId === lineId);
  return [sku ?? 'another line', ...named];
}

const readsBack = ({ kind }: Resolution): boolean => kind === 'cashier' || kind === 'change';

/** What came out wrong for one sentence, each with the replies that led to it. */
class Wrong {
  readonly #replies = new Map<string, string[]>();
  note(what: string | null, { how }: Reply): void {
    if (what !== null) this.#replies.set(what, [...(this.#replies.get(what) ?? []), how]);
  }
  lines(): string[] {
    return [...this.#replies].map(([what, replies]) => `${what}, for: ${replies.join('; ')}`);
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Situations
 * ------------------------------------------------------------------------------------------ */

interface Situation {
  readonly when: string;
  /** False when a part of the utterance itself is cut or taken out. */
  readonly whole: boolean;
  /** True when the question which coffee to add is open. */
  readonly whichCoffee?: boolean;
  readonly begin: () => Promise<Harness>;
  /** The whole utterance, for a sentence. */
  readonly utterance: (sentence: string) => string;
}

const asItIs = (sentence: string): string => sentence;
const onTheBill = (lines: typeof NO_COFFEE | undefined = NO_COFFEE): Harness => harness({ lines });

/** The call has asked which coffee is to be added, after these words. */
async function askedWhich(task = 'Add a coffee.'): Promise<Harness> {
  const h = onTheBill();
  expect(await says(h, task, lacking('item')), task).toEqual(
    whichItem([h.item('COF-I'), h.item('COF-F')]),
  );
  return h;
}

/** The call has asked which item a question is about. */
async function askedForAQuestion(): Promise<Harness> {
  const h = onTheBill();
  const asked = await says(h, 'How much is it?', PLAIN);
  expect(asked).toMatchObject({ kind: 'clarify', question: { kind: 'whichItem' } });
  return h;
}

/** Longer than what is kept of a sentence, and shorter than what is read of it. */
const LONG_TASK = `Add a coffee. ${'I am at the counter now and my daughter waits outside in the car. '.repeat(3)}`;
const WITH_UM = `Add a coffee.${' Um.'.repeat(50)}`;
const cut = (sentence: string): string => `${sentence}${' Um.'.repeat(80)}`;
const withDigits = (sentence: string): string => `${sentence} ${'4'.repeat(16)}.`;

const CUT: readonly Situation[] = [
  {
    when: 'the utterance itself is cut',
    whole: false,
    begin: () => Promise.resolve(onTheBill()),
    utterance: cut,
  },
  {
    when: 'a long run of digits is taken out of the utterance',
    whole: false,
    begin: () => Promise.resolve(onTheBill()),
    utterance: withDigits,
  },
];

const SITUATIONS: readonly Situation[] = [
  {
    when: 'nothing was asked before',
    whole: true,
    begin: () => Promise.resolve(onTheBill()),
    utterance: asItIs,
  },
  {
    when: 'the call has asked which coffee',
    whole: true,
    whichCoffee: true,
    begin: () => askedWhich(),
    utterance: asItIs,
  },
  {
    when: 'it has asked that after a sentence of more than 200 characters',
    whole: true,
    whichCoffee: true,
    begin: () => askedWhich(LONG_TASK),
    utterance: asItIs,
  },
  {
    when: 'it has asked that after a sentence with fifty "Um."',
    whole: true,
    whichCoffee: true,
    begin: () => askedWhich(WITH_UM),
    utterance: asItIs,
  },
  {
    when: 'it has asked which item a question is about',
    whole: true,
    begin: askedForAQuestion,
    utterance: asItIs,
  },
  ...CUT,
];

it('[T06] the long first sentences are longer than what is kept, and not than what is read', () => {
  for (const task of [LONG_TASK, WITH_UM]) {
    expect(task.length).toBeGreaterThan(200);
    expect(task.length).toBeLessThanOrEqual(300);
  }
  expect(cut('').length).toBeGreaterThan(300);
});

/* ------------------------------------------------------------------------------------------ *
 * Additions
 * ------------------------------------------------------------------------------------------ */

interface Sentence {
  readonly words: string;
  readonly item: 'Filter' | 'Instant' | 'Rice';
  /** The words ask to have that one item of the store, by a word of its name. */
  readonly toHave: boolean;
}
const toHave = (words: string, item: Sentence['item'] = 'Filter'): Sentence => ({
  words,
  item,
  toHave: true,
});
/** Words that only speak of the item, or name it in answer to a question. */
const naming = (words: string, item: Sentence['item'] = 'Filter'): Sentence => ({
  words,
  item,
  toHave: false,
});

/** These ask for nothing, also in answer to which coffee, whatever the reply proposes. */
const ASKS_OR_TELLS: readonly string[] = [
  'Is there filter coffee?',
  'I already took a filter coffee.',
];

const SENTENCES: readonly Sentence[] = [
  // With a verb, and without one.
  toHave('Add a filter coffee.'),
  toHave('I want filter coffee.'),
  toHave('Can I have a filter coffee?'),
  toHave('Please put a packet of filter coffee on the bill.'),
  toHave('A filter coffee, please.'),
  naming('Filter coffee.'),
  // With a number, and with "more".
  toHave('Add 2 filter coffees.'),
  toHave('Please add two packets of filter coffee.'),
  toHave('Two filter coffees, please.'),
  toHave('I want two more filter coffees.'),
  toHave('One more filter coffee.'),
  // Reported, and in two sentences.
  toHave('My son said add a filter coffee.'),
  toHave('I forgot something. Add a filter coffee.'),
  toHave('I forgot the filter coffee. Please add it.'),
  toHave('I need to think about the filter coffee.'),
  // With a request about an item on the bill after it and before it.
  toHave('Add a filter coffee and remove the tea.'),
  toHave('Remove the tea and add a filter coffee.'),
  toHave('Add a filter coffee and two more teas.'),
  toHave('Add one more tea and two filter coffees.'),
  // With a question beside it.
  toHave('Add a filter coffee, and what is my total?'),
  toHave('What is my total? Add a filter coffee.'),
  toHave('How much is the tea, and add a filter coffee.'),
  // Answers to the question which coffee.
  naming('The filter one.'),
  toHave('I want the filter coffee.'),
  toHave('Add the filter one.'),
  toHave('Give me two filter coffees.'),
  // Another item than the filter coffee.
  toHave('Add a bag of rice.', 'Rice'),
  toHave('I want two bags of rice.', 'Rice'),
  toHave('Add one more rice and remove the bread.', 'Rice'),
  toHave('Add an instant coffee.', 'Instant'),
  naming('The instant one.', 'Instant'),
  // A question and a report.
  ...ASKS_OR_TELLS.map((words) => naming(words)),
];

describe.each(SITUATIONS)('[T06] additions, when $when', (situation) => {
  const { when, whole, whichCoffee, begin, utterance } = situation;
  it.each(SENTENCES)(
    '[T04] [T06] "$words" leads to no request but one that the reply proposes',
    async ({ words, item, toHave: asksToHave }) => {
      const noAddition = whichCoffee === true && ASKS_OR_TELLS.includes(words);
      const other = item === 'Filter' ? 'Instant' : 'Filter';
      const wrong = new Wrong();
      for (const one of [...without(item, other), ...withAddition(item, other)]) {
        const h = await begin();
        const { came, proposed } = await saysWith(h, utterance(words), one);
        wrong.note(notProposed(h, came, proposed), one);
        if (!whole && readsBack(came)) wrong.note('reads back words that were not all used', one);
        if (noAddition && came.kind === 'cashier' && came.asked.kind === 'addition') {
          wrong.note('reads back an addition of words that ask for none', one);
        }
        const said = h.words(came) ?? '';
        const notThere = `${h.item(SKU[item]).name} is not on the bill.`;
        if (asksToHave && said === notThere) wrong.note(`says "${said}"`, one);
      }
      expect(wrong.lines(), `"${words}", when ${when}`).toEqual([]);
    },
  );

  it(`[T04] ${whole ? 'an addition that the reply proposes is read back' : 'not even an addition that the reply proposes is read back'}`, async () => {
    for (const [words, quantity] of [
      ['Add a filter coffee.', 1],
      ['Give me two filter coffees.', 2],
    ] as const) {
      const came = await says(await begin(), utterance(words), adding('Filter', quantity));
      expect(came, words).toEqual(whole ? addition(quantity) : NOT_ALL_HEARD);
    }
  });
});

function addition(quantity: number): Resolution {
  return {
    kind: 'cashier',
    asked: {
      kind: 'addition',
      item: { sku: 'COF-F', variant: STANDARD_VARIANT },
      quantity,
    },
  };
}

/* ------------------------------------------------------------------------------------------ *
 * The item of a topic
 * ------------------------------------------------------------------------------------------ */

/** "It" is the bread here, or nothing that can be told: never the tea. */
const ABOUT_IT: readonly string[] = [
  'Remove the bread and ask the cashier about it.',
  'Ask the cashier about it and remove the bread.',
];
const TOPIC_SENTENCES: readonly string[] = [
  // One item, and two.
  'Ask the cashier about the tea.',
  'The bread packet is open.',
  'Ask the cashier about the tea and the bread.',
  // None, and one pointed at.
  'I want to ask the cashier about one of the items.',
  'Something here is torn.',
  'Ask the cashier about it.',
  'This is torn.',
  // One that another request of the sentence is about, with the topic behind it and before it.
  'Remove the bread and ask the cashier about the tea.',
  'Remove the bread and ask the cashier a question.',
  'I have a question for the cashier, and remove the bread.',
  ...ABOUT_IT,
  // One that is not on the bill.
  'Ask the cashier about the filter coffee.',
  'Ask the cashier about the filter coffee and the tea.',
];

const TOPICS: readonly Reply[] = (['itemQuestion', 'itemReplacement'] as const).flatMap((name) => [
  topic(name),
  ...(['Tea', 'Bread', 'Filter'] as const).map((label) => topic(name, label)),
]);
const TOPIC_REPLIES: readonly Reply[] = [
  ...TOPICS,
  ...TOPICS.flatMap((one) => [
    several(removing('Bread'), one),
    several(one, removing('Bread')),
    several(topic('bag'), one),
    several(one, topic('bag')),
    withTotal(one),
  ]),
  several(topic('itemQuestion', 'Tea'), topic('itemReplacement', 'Bread')),
  several(topic('itemReplacement', 'Bread'), topic('itemQuestion', 'Tea')),
  several(topic('itemQuestion'), topic('itemReplacement', 'Tea')),
  several(topic('itemReplacement', 'Bread'), topic('itemQuestion')),
  several(removing('Bread'), topic('itemQuestion'), topic('itemReplacement', 'Tea')),
];

/** The call has answered a question about the tea, so that "it" is the tea. */
async function spokenOfTea(): Promise<Harness> {
  const h = onTheBill();
  expect((await says(h, 'How much is the tea?', asking('unitPrice', 'Tea'))).kind).toBe('query');
  return h;
}

const TOPIC_SITUATIONS: readonly Situation[] = [
  ...SITUATIONS,
  { when: 'the tea was spoken of', whole: true, begin: spokenOfTea, utterance: asItIs },
];

describe.each(TOPIC_SITUATIONS)(
  '[T06] the item of a topic, when $when',
  ({ when, whole, begin, utterance }) => {
    it.each(TOPIC_SENTENCES)(
      '[T04] [T06] "%s" is about the item that the reply proposes for the topic, or about none',
      async (words) => {
        const wrong = new Wrong();
        for (const one of TOPIC_REPLIES) {
          const h = await begin();
          const { came, proposed } = await saysWith(h, utterance(words), one);
          wrong.note(notProposed(h, came, proposed), one);
          if (!whole && readsBack(came)) wrong.note('reads back words that were not all used', one);
          const others = topicItems(h, came).filter((item) => item !== null && item !== 'BRD');
          if (ABOUT_IT.includes(words) && others.length > 0) {
            wrong.note(`has a topic about ${others.join(', ')}`, one);
          }
        }
        expect(wrong.lines(), `"${words}", when ${when}`).toEqual([]);
      },
    );

    // After "How much is it?" the words that name the tea answer the question which item that was
    // about. It can make no request, so they keep the line of such an answer and no topic is raised.
    const answersAQuestion = begin === askedForAQuestion;
    const isRaised = whole && !answersAQuestion;

    it(`[T04] ${isRaised ? 'a topic is read back with the item that the reply proposes and the words name' : 'not even a topic that the reply proposes for the item named is read back'}`, async () => {
      const h = await begin();
      const words = 'Ask the cashier about the tea.';
      const came = await says(h, utterance(words), topic('itemQuestion', 'Tea'));
      if (isRaised) {
        expect(came).toEqual(raised('itemQuestion', h.lineOf('TEA')));
      } else if (answersAQuestion) {
        expect(came).toEqual({ kind: 'refuse', reason: 'notARequest', item: h.item('TEA') });
        expect(h.words(came)).toBe('I did not take that as a request. Nothing was sent.');
      } else {
        expect(came).toEqual(NOT_ALL_HEARD);
      }
    });
  },
);

function raised(name: Topic, lineId: string | null = null): object {
  return { kind: 'cashier', asked: { kind: 'topic', topic: { topic: name, lineId } } };
}

/* ------------------------------------------------------------------------------------------ *
 * The line for words that ask to have an item of the store, without an addition in the reply
 * ------------------------------------------------------------------------------------------ */

/** Replies without an addition of the filter coffee, each of which must not end "not on the bill". */
const NO_ADDITION: readonly Reply[] = [
  ...[0, 1, 5].map((quantity) => settingTo('Filter', quantity)),
  ...[-1, 1, 2].map((delta) => changingBy('Filter', delta)),
  removing('Filter'),
  checking('Filter', 'price'),
  checking('Filter', 'discount'),
  ...[changingBy('Tea', 1), settingTo('Tea', 2), removing('Tea')],
  PLAIN,
  ...[lacking('item'), lacking('count'), lacking('count', 'Filter')],
  UNSUPPORTED,
  watching('Filter'),
  FINISH,
];

describe('[T04] words that ask to have an item of the store, and a reply that does not add it', () => {
  it.each(NO_ADDITION)(
    '[T04] "Add a filter coffee." gets the recovery prompt, and not that it is not on the bill: $how',
    async (one) => {
      // With the other coffee on the bill, and with no coffee on it.
      for (const h of [harness(), onTheBill()]) {
        const came = await says(h, 'Add a filter coffee.', one);
        expect(came).toEqual(UNUSABLE);
        expect(firstLine(h, came)).toBe(SAY_AGAIN);
        expect(h.words(came)).toBe(SAY_AGAIN_WITH_KEYS);
      }
    },
  );

  it.each(NO_ADDITION)(
    '[T04] the question which coffee stays open after it, and is answered by a proposed addition: $how',
    async (one) => {
      const h = await askedWhich();
      expect(await says(h, 'Add a filter coffee.', one)).toEqual(UNUSABLE);
      expect(await says(h, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
    },
  );

  it.each([PLAIN, UNSUPPORTED, settingTo('Filter', 1), lacking('item')])(
    '[T04] the question how many should remain stays open after it as well: $how',
    async (one) => {
      const h = onTheBill();
      expect(await says(h, 'Change the tea.', lacking('count', 'Tea'))).toMatchObject({
        kind: 'clarify',
        question: { kind: 'howManyRemain' },
      });
      expect(await says(h, 'Add a filter coffee.', one)).toEqual(UNUSABLE);
      expect(await says(h, 'Three.', settingTo('Tea', 3))).toMatchObject({
        kind: 'change',
        change: { lineId: h.lineOf('TEA'), proposal: { kind: 'setQuantity', quantity: 3 } },
      });
    },
  );

  it.each([PLAIN, UNSUPPORTED])(
    '[T04] "Add a filter coffee and remove the tea." gets the recovery prompt: $how',
    async (one) => {
      const h = onTheBill();
      const came = await says(h, 'Add a filter coffee and remove the tea.', one);
      expect(came).toMatchObject(UNUSABLE);
      expect(firstLine(h, came)).toBe(SAY_AGAIN);
    },
  );

  it.each([settingTo('Filter', 1), changingBy('Filter', 1), lacking('item')])(
    '[T04] "Add a filter coffee and remove the tea.": the first gets the recovery prompt, the removal is named and does not take its place: $how',
    async (one) => {
      const h = onTheBill();
      const words = 'Add a filter coffee and remove the tea.';
      const came = await says(h, words, several(one, removing('Tea')));
      expect(came).toMatchObject(UNUSABLE);
      expect(firstLine(h, came)).toBe(SAY_AGAIN);
      expect(leftOf(came)).toEqual([{ what: 'remove', item: h.item('TEA') }]);
    },
  );

  it.each(['I want the filter coffee.', 'Add the filter one.', 'Give me two filter coffees.'])(
    '[T06] after a request that was not all kept "%s" is asked for again, and is added when the reply proposes it',
    async (words) => {
      const quantity = words.includes('two') ? 2 : 1;
      for (const task of [LONG_TASK, WITH_UM]) {
        for (const one of NO_ADDITION) {
          const came = await says(await askedWhich(task), words, one);
          expect(came, one.how).toEqual(UNUSABLE);
        }
        const proposed = await says(await askedWhich(task), words, adding('Filter', quantity));
        expect(proposed).toEqual(addition(quantity));
      }
    },
  );

  it('[T06] after a request that was not all kept a bare answer is no request, also when the reply proposes the addition', async () => {
    for (const task of [LONG_TASK, WITH_UM]) {
      const h = await askedWhich(task);
      const came = await says(h, 'The filter one.', adding('Filter', 1));
      expect(came).toEqual(NOT_ALL_HEARD);
      expect(firstLine(h, came)).toBe(FEWER_WORDS);
    }
  });

  it.each(['I want the filter coffee.', 'Add a filter coffee.'])(
    '[T06] after the question which item a question is about, "%s" is asked for again, and is added when the reply proposes it',
    async (words) => {
      for (const one of NO_ADDITION) {
        expect(await says(await askedForAQuestion(), words, one), one.how).toEqual(UNUSABLE);
      }
      const proposed = await says(await askedForAQuestion(), words, adding('Filter', 1));
      expect(proposed).toEqual(addition(1));
    },
  );

  it.each([
    adding('Filter', 5),
    several(settingTo('Filter', 1), adding('Filter', 5)),
    several(adding('Filter', 5), settingTo('Filter', 1)),
    several(changingBy('Filter', 1), adding('Filter', 5)),
    several(adding('Filter', 5), changingBy('Filter', 1)),
  ])(
    '[T06] an addition of five that the words do not bear out is not read back as one, also with a request for one beside it: $how',
    async (one) => {
      expect(await says(onTheBill(), 'I want the filter coffee.', one)).toMatchObject(UNUSABLE);
    },
  );
});

describe('[T06] words of which a part was cut or taken out', () => {
  const PARTLY = CUT.flatMap(({ when, utterance }) =>
    [...NO_ADDITION, adding('Filter', 1)].map((one) => ({ when, utterance, ...one })),
  );

  it.each(PARTLY)(
    '[T06] "Add a filter coffee.", when $when, is asked for in fewer words: $how',
    async ({ utterance, how, answer }) => {
      const h = onTheBill();
      const came = await says(h, utterance('Add a filter coffee.'), { how, answer });
      expect(came).toMatchObject({ kind: 'refuse', reason: 'notAllHeard' });
      expect(firstLine(h, came)).toBe(FEWER_WORDS);
    },
  );

  it.each(
    CUT.flatMap(({ when, utterance }) =>
      [PLAIN, removing('Filter'), adding('Filter', 1)].map((one) => ({ when, utterance, one })),
    ),
  )(
    '[T06] "Remove the filter coffee.", when $when, is asked for in fewer words, and not said to be about an item that is not on the bill: $one.how',
    async ({ utterance, one }) => {
      const h = onTheBill();
      const came = await says(h, utterance('Remove the filter coffee.'), one);
      expect(came).toMatchObject({ kind: 'refuse', reason: 'notAllHeard' });
      expect(firstLine(h, came)).toBe(FEWER_WORDS);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Words that take the item away, and answers that say no more than its name or put it off
 * ------------------------------------------------------------------------------------------ */

describe('[F04] words that take the item away, and a reply that adds it', () => {
  it.each(
    [
      'Remove the filter coffee.',
      'Take off the filter coffee.',
      'Get rid of the filter coffee.',
    ].flatMap((words) => [1, 2].map((quantity) => ({ words, quantity }))),
  )(
    '[F04] "$words" is about an item that is not on the bill, also when the reply adds $quantity of it',
    async ({ words, quantity }) => {
      const h = onTheBill();
      const came = await says(h, words, adding('Filter', quantity));
      expect(came).toEqual({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') });
      expect(h.words(came)).toBe(NOT_ON_BILL);
    },
  );

  it.each([
    'Remove the tea and add a filter coffee.',
    'Take the tea off and put a filter coffee on.',
    'Get rid of the tea, I want the filter coffee.',
  ])(
    '[T04] "%s" takes away another item: the addition that the reply proposes is read back',
    async (words) => {
      expect(await says(onTheBill(), words, adding('Filter', 1))).toMatchObject(addition(1));
    },
  );

  it('[T06] "Remove the filter coffee." in answer to which coffee is never an addition', async () => {
    for (const quantity of [1, 2]) {
      const h = await askedWhich();
      const came = await says(h, 'Remove the filter coffee.', adding('Filter', quantity));
      expect(readsBack(came)).toBe(false);
    }
  });
});

describe('[T06] the answer to which coffee, after a request that was kept whole or not', () => {
  it('[T06] after one that was not all kept "The filter one." is asked for in fewer words when the reply adds it, with the keys when it is the second failure in a row', async () => {
    const h = await askedWhich(LONG_TASK);
    const first = await says(h, 'The filter one.', adding('Filter', 1));
    expect(first).toEqual(NOT_ALL_HEARD);
    expect(firstLine(h, first)).toBe(FEWER_WORDS);

    // A reply that finds no request is the first failure, and leaves the question open.
    const after = await askedWhich(LONG_TASK);
    expect(await says(after, 'The filter one.', PLAIN)).toEqual(UNUSABLE);
    const second = await says(after, 'The filter one.', adding('Filter', 1));
    expect(second).toEqual(NOT_ALL_HEARD);
    expect(after.words(second)).toBe(FEWER_WORDS_WITH_KEYS);
  });

  it('[T04] after one that was not all kept "The filter one." with a plain clarification gets the recovery prompt, the second time with the keys', async () => {
    const h = await askedWhich(LONG_TASK);
    const first = await says(h, 'The filter one.', PLAIN);
    expect(first).toEqual(UNUSABLE);
    expect(firstLine(h, first)).toBe(SAY_AGAIN);
    const second = await says(h, 'The filter one.', PLAIN);
    expect(second).toEqual(UNUSABLE);
    expect(h.words(second)).toBe(SAY_AGAIN_WITH_KEYS);
  });

  it('[T04] after one that was not all kept "I want the filter coffee." is read back when the reply adds one', async () => {
    const h = await askedWhich(LONG_TASK);
    expect(await says(h, 'I want the filter coffee.', adding('Filter', 1))).toEqual(addition(1));
  });

  it.each([
    { kept: 'kept whole', task: 'Add a coffee.', one: settingTo('Filter', 1) },
    { kept: 'kept whole', task: 'Add a coffee.', one: PLAIN },
    { kept: 'not all kept', task: LONG_TASK, one: PLAIN },
  ])(
    '[T04] "Filter coffee later." puts it off, and nothing was sent, after a request that was $kept: $one.how',
    async ({ task, one }) => {
      const h = await askedWhich(task);
      const came = await says(h, 'Filter coffee later.', one);
      expect(readsBack(came)).toBe(false);
      expect(firstLine(h, came)).toBe('All right. Nothing was sent.');
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * What a proposed addition still comes to, where the words alone cannot tell more
 * ------------------------------------------------------------------------------------------ */

describe('[T04] the limits of the check of a proposed addition', () => {
  it('[T04] a limit: "Remove the tea and the filter coffee." reads back the addition that the reply proposes, and names the tea as left', async () => {
    const h = onTheBill();
    const words = 'Remove the tea and the filter coffee.';
    const came = await says(h, words, adding('Filter', 1));
    expect(came).toMatchObject(addition(1));
    expect(leftOf(came)).toEqual([{ what: 'remove', item: h.item('TEA') }]);
  });

  it('[T04] "Take the tea off and a filter coffee please." asks for the addition in nearly the same words, and it is read back', async () => {
    const words = 'Take the tea off and a filter coffee please.';
    expect(await says(onTheBill(), words, adding('Filter', 1))).toMatchObject(addition(1));
  });

  /**
   * The call has asked which coffee, with only the bread on the bill. A tea in the words is one of the
   * items it asks about, and a bag is named as left.
   */
  async function askedAfter(task: string): Promise<Harness> {
    const h = onTheBill([{ sku: 'BRD', quantity: 1 }]);
    const asked = ['COF-I', ...(task.includes('tea') ? ['TEA'] : []), 'COF-F'];
    expect(await says(h, task, lacking('item')), task).toMatchObject(
      whichItem(asked.map((sku) => h.item(sku))),
    );
    return h;
  }

  it.each(['Add two teas and a coffee.', 'Add two more. Also a coffee.'])(
    '[T04] a limit: after "%s" "The filter one." is read back as two, because the check cannot tell what the two was said of, and a proposal of one is asked for again',
    async (task) => {
      const two = await says(await askedAfter(task), 'The filter one.', adding('Filter', 2));
      expect(two).toEqual(addition(2));
      const one = await says(await askedAfter(task), 'The filter one.', adding('Filter', 1));
      expect(one).toEqual(UNUSABLE);
    },
  );

  it.each([1, 2])(
    '[T04] a limit: after "Add a coffee and a bag." "The filter one." is asked for again when the reply adds %d, and "Add a filter coffee." after it is read back',
    async (quantity) => {
      const h = await askedAfter('Add a coffee and a bag.');
      expect(await says(h, 'The filter one.', adding('Filter', quantity))).toEqual(UNUSABLE);
      expect(await says(h, 'Add a filter coffee.', adding('Filter', 1))).toEqual(addition(1));
    },
  );

  it.each(['Take the tea off and a coffee please.', 'Remove the tea and add a coffee.'])(
    '[T04] after "%s" the call asks whether the tea is meant, and "The filter one." is read back as the addition of one that the reply proposes',
    async (task) => {
      const h = onTheBill();
      const question = await says(h, task, lacking('item'));
      expect(question).toMatchObject(whichItem([h.item('TEA')]));
      expect(h.words(question)).toBe('Do you mean tea?');
      expect(await says(h, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
    },
  );

  it.each([
    'I want an extra filter coffee.',
    'An extra filter coffee please.',
    'Bring down a filter coffee.',
  ])('[T04] "%s" is read back as the addition of one that the reply proposes', async (words) => {
    expect(await says(onTheBill(), words, adding('Filter', 1))).toEqual(addition(1));
  });

  it.each(['Reduce the filter coffee.', 'I want less filter coffee.'])(
    '[T04] a limit: "%s" is read back as the addition of one when the reply adds one, because the call does not hold words for less against it',
    async (words) => {
      expect(await says(onTheBill(), words, adding('Filter', 1))).toEqual(addition(1));
    },
  );

  it('[T04] "One fewer filter coffee." is asked for again, and nothing is read back, when the reply adds one', async () => {
    const h = onTheBill();
    const came = await says(h, 'One fewer filter coffee.', adding('Filter', 1));
    expect(came).toEqual(UNUSABLE);
    expect(firstLine(h, came)).toBe(SAY_AGAIN);
  });

  it.each(['Add many filter coffees.', 'Add a lot of filter coffees.'])(
    '[T04] a limit: "%s" is read back as one when the reply adds one, because the words give no number',
    async (words) => {
      expect(await says(onTheBill(), words, adding('Filter', 1))).toEqual(addition(1));
    },
  );

  it('[T04] a limit: "Filter coffee, I changed my mind." in answer to which coffee is read back when the reply adds one, because the call does not know these words for a refusal', async () => {
    const words = 'Filter coffee, I changed my mind.';
    expect(await says(await askedWhich(), words, adding('Filter', 1))).toEqual(addition(1));
  });

  it('[T04] a limit: beside the request to talk with the cashier "Filter coffee, I changed my mind" still names the coffee as left, and no addition is read back', async () => {
    const h = await askedWhich();
    const words = 'Filter coffee, I changed my mind, and call the manager.';
    const came = await says(h, words, topic('talk'));
    expect(came).toMatchObject(raised('talk'));
    expect(leftOf(came)).toEqual([{ what: 'add', item: h.item('COF-F') }]);
  });

  it.each([
    settingTo('Filter', 1),
    changingBy('Filter', 1),
    lacking('item'),
    lacking('count'),
    adding('Filter', 1),
  ])(
    '[T06] a limit: after a request that was not all kept "The filter one." is asked for in fewer words, and the question which coffee is over: $how',
    async (one) => {
      for (const task of [LONG_TASK, WITH_UM]) {
        const h = await askedWhich(task);
        const came = await says(h, 'The filter one.', one);
        expect(came).toEqual(NOT_ALL_HEARD);
        expect(firstLine(h, came)).toBe(FEWER_WORDS);
        // With the question still open the same answer would be asked for in fewer words again.
        expect(await says(h, 'The filter one.', adding('Filter', 1))).toEqual(UNUSABLE);
      }
    },
  );

  it('[T06] a limit: after a request that was not all kept "Filter coffee later." is asked for in fewer words when the reply gives a quantity of one', async () => {
    const h = await askedWhich(LONG_TASK);
    const came = await says(h, 'Filter coffee later.', settingTo('Filter', 1));
    expect(came).toEqual(NOT_ALL_HEARD);
    expect(firstLine(h, came)).toBe(FEWER_WORDS);
  });

  /** The call has asked which coffee to remove, and then the line of the filter coffee has gone. */
  async function lineGone(): Promise<Harness> {
    const lines = [...NO_COFFEE, { sku: 'COF-I', quantity: 1 }, { sku: 'COF-F', quantity: 1 }];
    const h = harness({ lines });
    expect(await says(h, 'Remove coffee.', PLAIN)).toEqual(
      whichItem([h.item('COF-I'), h.item('COF-F')]),
    );
    h.act((facades) => {
      facades.register.setQuantity('COF-F', 0);
    });
    return h;
  }

  it.each(['The filter one.', 'Filter coffee.'])(
    '[T04] "%s" in answer to which coffee to remove is about an item whose line has gone, also when the reply adds it',
    async (words) => {
      const h = await lineGone();
      const came = await says(h, words, adding('Filter', 1));
      expect(came).toEqual({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') });
      expect(h.words(came)).toBe(NOT_ON_BILL);
    },
  );

  it('[T04] "I want the filter coffee." in the same place asks to have it: the addition that the reply proposes is read back', async () => {
    const came = await says(await lineGone(), 'I want the filter coffee.', adding('Filter', 1));
    expect(came).toEqual(addition(1));
  });

  it('[T04] "Check the price of the filter coffee." is about an item that is not on the bill, also when the reply adds it', async () => {
    const h = onTheBill();
    const came = await says(h, 'Check the price of the filter coffee.', adding('Filter', 1));
    expect(came).toEqual({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') });
    expect(h.words(came)).toBe(NOT_ON_BILL);
  });

  it.each([
    'Get me a filter coffee off the shelf.',
    'Take a filter coffee out of the rack for me.',
    'Check out a filter coffee for me.',
  ])(
    '[T04] a limit: "%s" is refused as not on the bill, also when the reply adds one, because the call takes the words for a removal or a check',
    async (words) => {
      const h = onTheBill();
      const came = await says(h, words, adding('Filter', 1));
      expect(came).toEqual({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') });
      expect(readsBack(came)).toBe(false);
      expect(h.words(came)).toBe(NOT_ON_BILL);
    },
  );

  it('[T04] a limit: "Make the filter coffee one." is read back as the addition of one when the reply adds one', async () => {
    const came = await says(onTheBill(), 'Make the filter coffee one.', adding('Filter', 1));
    expect(came).toEqual(addition(1));
  });

  it('[T04] a limit: "Swap the tea for a filter coffee." reads back the addition that the reply proposes, and does not name the tea as left', async () => {
    const words = 'Swap the tea for a filter coffee.';
    const came = await says(onTheBill(), words, adding('Filter', 1));
    expect(came).toEqual(addition(1));
  });
});

describe('[T06] an answer to which coffee that asks or tells something, and a reply that adds it', () => {
  it.each(['Is there filter coffee?', 'I already took a filter coffee.'])(
    '[T06] "%s" by itself is no request',
    async (words) => {
      const h = onTheBill();
      const came = await says(h, words, adding('Filter', 1));
      expect(came).toMatchObject({ kind: 'refuse', reason: 'notARequest' });
      expect(h.words(came)).toBe('I did not take that as a request. Nothing was sent.');
    },
  );

  it.each([
    'Is there filter coffee?',
    'Do you have the filter one?',
    'I already took a filter coffee.',
    'I have the filter one at home.',
    'Filter coffee another time.',
    // These may well mean the filter coffee. The call cannot tell such an answer from a report or a
    // question, so it reads nothing back and the question stays open for a plainer answer.
    'It is the filter one.',
    "It's the filter one.",
    'That would be the filter one.',
    'The filter one?',
  ])(
    '[T04] [T06] "%s" is asked for again, and the question stays open: "The filter one." after it is read back',
    async (words) => {
      const h = await askedWhich();
      const came = await says(h, words, adding('Filter', 1));
      expect(came).toEqual(UNUSABLE);
      expect(firstLine(h, came)).toBe(SAY_AGAIN);
      expect(await says(h, 'The filter one.', adding('Filter', 1))).toEqual(addition(1));
    },
  );

  it.each([
    'The filter one.',
    'Can I have the filter one?',
    'I think the filter one.',
    'Yes, the filter one.',
  ])('[T04] "%s" asks for it or only names it, and is read back', async (words) => {
    expect(await says(await askedWhich(), words, adding('Filter', 1))).toEqual(addition(1));
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What the words still lead to without an addition in the reply
 * ------------------------------------------------------------------------------------------ */

describe('[T04] what refuses, asks or only names stays', () => {
  it.each([PLAIN, UNSUPPORTED])(
    '[T04] "Add a coffee." with two in the store is no request, and no item is named: $how',
    async (one) => {
      const h = onTheBill();
      const came = await says(h, 'Add a coffee.', one);
      expect(came).toEqual({ kind: 'refuse', reason: 'notOnBill', item: null });
      expect(h.words(came)).toBe('Nothing was sent.');
    },
  );

  it.each([
    lacking('range'),
    lacking('range', 'Filter'),
    adding('Filter', 99),
    settingTo('Filter', 99),
  ])('[F04] "Add 150 filter coffees." gets the limits of an addition: $how', async (one) => {
    for (const h of [harness(), onTheBill()]) {
      const came = await says(h, 'Add 150 filter coffees.', one);
      expect(came).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange', toAdd: true });
      expect(h.words(came)).toBe(LIMIT_TO_ADD);
    }
  });

  it.each([
    several(removing('Tea'), settingTo('Filter', 1)),
    several(removing('Tea'), changingBy('Filter', 1)),
    several(removing('Tea'), lacking('item')),
    removing('Tea'),
  ])(
    '[T04] "Remove the tea and add a filter coffee.": the removal is read back and the coffee is only named as left: $how',
    async (one) => {
      const h = onTheBill();
      const came = await says(h, 'Remove the tea and add a filter coffee.', one);
      expect(came).toMatchObject({
        kind: 'change',
        change: { lineId: h.lineOf('TEA'), proposal: { kind: 'remove' } },
      });
      expect(leftOf(came).map(({ item }) => item)).toEqual([h.item('COF-F')]);
    },
  );

  it.each([
    { one: asking('unitPrice', 'Filter'), kind: 'questions' },
    { one: asking('onBill', 'Filter'), kind: 'questions' },
    { one: ASKS_TOTAL, kind: 'query' },
    { one: topic('bag'), kind: 'cashier' },
    { one: topic('talk'), kind: 'cashier' },
    { one: plainly('help', { kind: 'help' }), kind: 'help' },
    { one: plainly('repeat', { kind: 'repeat' }), kind: 'repeat' },
    { one: plainly('stop the watch', { kind: 'stopWatch' }), kind: 'stopWatch' },
    { one: plainly('the alerts', { kind: 'alerts', repeats: true }), kind: 'alerts' },
    { one: plainly('the reading', { kind: 'reading', level: 'totals' }), kind: 'reading' },
  ])(
    '[T04] "Add a filter coffee." with a reply of the kind $kind is taken up as that: $one.how',
    async ({ one, kind }) => {
      const came = await says(onTheBill(), 'Add a filter coffee.', one);
      expect(came.kind).toBe(kind);
      expect(came).not.toMatchObject({ asked: { kind: 'addition' } });
    },
  );

  it.each([
    'Remove the filter coffee.',
    'Check the price of the filter coffee.',
    'Make the filter coffee one.',
  ])('[T04] "%s" is about an item that is not on the bill, and is told so', async (words) => {
    const replies = [
      removing('Filter'),
      checking('Filter', 'price'),
      settingTo('Filter', 1),
      lacking('item'),
      PLAIN,
      UNSUPPORTED,
    ];
    for (const one of replies) {
      const h = harness();
      const came = await says(h, words, one);
      expect(came, one.how).toEqual({ kind: 'refuse', reason: 'notOnBill', item: h.item('COF-F') });
      expect(h.words(came)).toBe(NOT_ON_BILL);
    }
  });

  it.each([
    "I don't want the filter coffee.",
    'No filter coffee, please.',
    "Don't add a filter coffee.",
    'Did you add a filter coffee?',
    'I already added a filter coffee.',
  ])('[T06] "%s" asks for nothing, whatever the reply is', async (words) => {
    for (const one of [...without('Filter', 'Instant'), adding('Filter', 1)]) {
      const { came } = await saysWith(onTheBill(), words, one);
      expect(came, one.how).not.toMatchObject({ asked: { kind: 'addition' } });
    }
  });
});

describe('[F04] the lines of a topic about an item', () => {
  /** The sample bill, on which the tea, the rice and the bread are. */
  const raisedBy = async (
    words: string,
    one: Reply,
  ): Promise<{ readonly h: Harness; readonly came: Resolution }> => {
    const h = harness();
    return { h, came: await says(h, words, one) };
  };

  it.each([
    { words: 'Ask the cashier about the tea.', one: topic('itemQuestion', 'Rice') },
    { words: 'This tea is torn.', one: topic('itemReplacement', 'Bread') },
    { words: 'Ask the cashier about the tea and the bread.', one: topic('itemQuestion', 'Rice') },
    // An item that is not on the bill is named like any other.
    { words: 'Ask the cashier about the filter coffee.', one: topic('itemQuestion', 'Tea') },
    { words: 'Ask the cashier about the tea.', one: topic('itemQuestion', 'Filter') },
  ])(
    '[F04] "$words" names an item and not the one proposed: the recovery prompt, and nothing is read back: $one.how',
    async ({ words, one }) => {
      const { h, came } = await raisedBy(words, one);
      expect(came).toEqual(UNUSABLE);
      expect(firstLine(h, came)).toBe(SAY_AGAIN);
    },
  );

  it('[F04] the same beside another request, which is named and does not take its place', async () => {
    const both = several(topic('itemQuestion', 'Rice'), removing('Bread'));
    const { h, came } = await raisedBy('Ask the cashier about the tea and remove the bread.', both);
    expect(came).toMatchObject(UNUSABLE);
    expect(leftOf(came)).toEqual([{ what: 'remove', item: h.item('BRD') }]);
  });

  it('[F04] words that refuse, only confirm, or answer a question that can make no request keep their own line', async () => {
    const other = topic('itemQuestion', 'Rice');
    const refused = await raisedBy("Don't ask the cashier about the tea.", other);
    expect(refused.came).toMatchObject({ kind: 'refuse', reason: 'notARequest' });
    const confirmed = await raisedBy('Yes please.', other);
    expect(confirmed.came).toMatchObject({ kind: 'refuse', reason: 'unsupported' });

    const h = await askedForAQuestion();
    const answered = await says(h, 'The tea.', topic('itemQuestion', 'Bread'));
    expect(answered).toMatchObject({ kind: 'refuse', reason: 'notARequest' });
  });

  it.each([
    ['Ask the cashier about the tea.', 'itemQuestion'],
    ['This tea is torn.', 'itemReplacement'],
    ['Ask the cashier about the tea and the bread.', 'itemQuestion'],
    ['Ask the cashier about it.', 'itemQuestion'],
  ] as const)(
    '[F04] "%s" with a reply that names no item goes without one, whatever the words name',
    async (words, name) => {
      const { came } = await raisedBy(words, topic(name));
      expect(came).toEqual(raised(name));
    },
  );

  it('[F04] words that name no item and point at none go without one, also when the item was spoken of', async () => {
    const words = 'Something here is torn.';
    const one = topic('itemReplacement', 'Tea');
    expect((await raisedBy(words, one)).came).toEqual(raised('itemReplacement'));
    expect(await says(await spokenOfTea(), words, one)).toEqual(raised('itemReplacement'));
  });

  it('[F04] words that name an item only for another request name none for the topic', async () => {
    const words = 'I have a question for the cashier, and remove the bread.';
    const both = several(topic('itemQuestion', 'Tea'), removing('Bread'));
    const { h, came } = await raisedBy(words, both);
    expect(came).toMatchObject(raised('itemQuestion'));
    expect(leftOf(came)).toEqual([{ what: 'remove', item: h.item('BRD') }]);
  });

  it('[F04] "Ask the cashier about it." is about the proposed item when the call remembers that one, or nothing; otherwise about none', async () => {
    const words = 'Ask the cashier about it.';
    const fresh = await raisedBy(words, topic('itemQuestion', 'Bread'));
    expect(fresh.came).toEqual(raised('itemQuestion', fresh.h.lineOf('BRD')));
    const same = await spokenOfTea();
    expect(await says(same, words, topic('itemQuestion', 'Tea'))).toEqual(
      raised('itemQuestion', same.lineOf('TEA')),
    );
    const other = await spokenOfTea();
    expect(await says(other, words, topic('itemQuestion', 'Bread'))).toEqual(
      raised('itemQuestion'),
    );
  });

  it.each([
    { one: topic('itemQuestion', 'Tea'), item: 'TEA' },
    { one: topic('itemQuestion', 'Rice'), item: null },
    { one: topic('itemQuestion'), item: null },
    { one: topic('itemQuestion', 'Filter'), item: null },
  ])(
    '[F04] a topic that is only named as left carries the item proposed for it when the words name it, or none: $one.how',
    async ({ one, item }) => {
      const words = 'Remove the bread and ask the cashier about the tea.';
      const { h, came } = await raisedBy(words, several(removing('Bread'), one));
      expect(came.kind).toBe('change');
      expect(leftOf(came)).toEqual([
        { what: 'cashier', item: item === null ? null : h.item(item), topic: 'itemQuestion' },
      ]);
    },
  );

  it('[F04] a topic that is left carries the item that another request of the reply is about too, when the words name it for both', async () => {
    const h = onTheBill();
    const words = 'Remove the bread and ask the cashier about the bread.';
    const came = await says(h, words, several(removing('Bread'), topic('itemQuestion', 'Bread')));
    expect(came).toMatchObject({
      kind: 'change',
      change: { lineId: h.lineOf('BRD'), proposal: { kind: 'remove' } },
    });
    expect(leftOf(came)).toEqual([{ what: 'cashier', item: h.item('BRD'), topic: 'itemQuestion' }]);
  });

  it('[F04] of two topics about the same item the second is left with that item', async () => {
    const h = onTheBill();
    const words = 'Is the tea fresh? And a different one of the tea please.';
    const both = several(topic('itemQuestion', 'Tea'), topic('itemReplacement', 'Tea'));
    const came = await says(h, words, both);
    expect(came).toMatchObject(raised('itemQuestion', h.lineOf('TEA')));
    expect(leftOf(came)).toEqual([
      { what: 'cashier', item: h.item('TEA'), topic: 'itemReplacement' },
    ]);
  });

  it('[F04] a topic that is left and proposed with an item that is not on the bill is left without one', async () => {
    const h = onTheBill();
    const words = 'Remove the tea and ask the cashier about the filter coffee.';
    const came = await says(h, words, several(removing('Tea'), topic('itemQuestion', 'Filter')));
    expect(came).toMatchObject({
      kind: 'change',
      change: { lineId: h.lineOf('TEA'), proposal: { kind: 'remove' } },
    });
    expect(leftOf(came)).toEqual([{ what: 'cashier', item: null, topic: 'itemQuestion' }]);
  });

  it('[F04] a limit: "Remove the bread and ask the cashier about the tea." leaves the topic with the bread when the reply proposes that, because the check cannot tell which of the two names the topic is about', async () => {
    const h = onTheBill();
    const words = 'Remove the bread and ask the cashier about the tea.';
    const came = await says(h, words, several(removing('Bread'), topic('itemQuestion', 'Bread')));
    expect(came).toMatchObject({
      kind: 'change',
      change: { lineId: h.lineOf('BRD'), proposal: { kind: 'remove' } },
    });
    expect(topicItems(h, came)).toEqual(['BRD']);
  });

  it.each(
    ABOUT_IT.flatMap((words) =>
      [
        several(removing('Bread'), topic('itemQuestion', 'Tea')),
        several(topic('itemQuestion', 'Tea'), removing('Bread')),
      ].flatMap((one) =>
        [
          { when: 'nothing was said before', begin: () => Promise.resolve(onTheBill()) },
          { when: 'the tea was spoken of', begin: spokenOfTea },
        ].map((state) => ({ words, one, ...state })),
      ),
    ),
  )(
    '[F04] "$words" has a topic without an item when the reply proposes the tea for it and $when: $one.how',
    async ({ words, one, begin }) => {
      const h = await begin();
      const came = await says(h, words, one);
      expect(readsBack(came)).toBe(true);
      expect(topicItems(h, came)).toEqual([null]);
    },
  );

  it('[F04] an item that is not on the bill is never the item of a topic', async () => {
    for (const words of ['Ask the cashier about the filter coffee.', 'Ask the cashier about it.']) {
      const { came } = await raisedBy(words, topic('itemQuestion', 'Filter'));
      expect(came, words).toEqual(raised('itemQuestion'));
    }
  });
});
