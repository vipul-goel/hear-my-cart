import { IntentSchema, type Intent, type RequestTopic } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import { defaultFakeIntent, type IntentContext } from '../../../../src/ai/index.js';
import type { Resolution } from '../../../../src/voice/dialog/types.js';
import type { ModelReply, ResolverHarness } from '../resolve/resolver-harness.js';
import {
  NOT_UNDERSTOOD,
  UNSUPPORTED,
  callOn,
  heardOut,
  waits,
  type Mode,
  type OpenCall,
} from './call-open-support.js';
import {
  ITEM_NAMES,
  changeOf,
  labelOf,
  proposing,
  skuOf,
  type BillName,
  type ItemName,
  type Proposed,
} from './open-support.js';

/*
 * What a caller says to have an item of the store added, or to get the cashier's help with a topic,
 * and what an utterance came to in a shape that can be compared (docs/FEATURES.md, F04). The sentences
 * are as people say them, mostly with no punctuation, and the replies of the model are made up here.
 */

/* ------------------------------------------------------------------------------------------ *
 * Sentences
 * ------------------------------------------------------------------------------------------ */

export interface AddSentence {
  readonly words: string;
  readonly item: ItemName;
  /** How many the model reports: 0 when the words say none. */
  readonly number: number;
  /** How many are to be added. */
  readonly quantity: number;
  /** A bill that has no active line of the item. Default: the sample. */
  readonly bill?: BillName;
}

const wants = (
  words: string,
  item: ItemName,
  number: number,
  bill: BillName = 'sample',
): AddSentence => ({ words, item, number, quantity: number === 0 ? 1 : number, bill });

/** An item that the store sells and that has no line on the bill. */
export const ADD_SENTENCES: readonly AddSentence[] = [
  wants('add a filter coffee', 'filter', 0),
  wants('add filter coffee', 'filter', 0),
  wants('can you put a packet of filter coffee on my bill', 'filter', 1),
  wants('i also want two packets of filter coffee', 'filter', 2),
  wants('get me a filter coffee as well please', 'filter', 1),
  wants('i forgot the filter coffee please add it', 'filter', 0),
  wants('please ask the cashier to add three filter coffees', 'filter', 3),
  wants('um could i have one filter coffee too', 'filter', 1),
  wants('add a bag of rice', 'rice', 1, 'noOffer'),
  wants('i would like two bags of rice also', 'rice', 2, 'noOffer'),
  // It was scanned and taken off again: it has no active line now.
  wants('add a loaf of bread', 'bread', 1, 'breadGone'),
];

export interface TopicSentence {
  readonly words: string;
  readonly topic: RequestTopic;
  /** The item on the bill that it is about. */
  readonly item?: ItemName;
  /** What the question must name. */
  readonly names: RegExp;
  /** What the caller said and the question must leave out. */
  readonly hides?: RegExp;
}

const about = (
  topic: RequestTopic,
  names: RegExp,
  sentences: readonly (string | readonly [words: string, hides: RegExp])[],
  item?: ItemName,
): TopicSentence[] =>
  sentences.map((sentence) => ({
    topic,
    names,
    ...(item === undefined ? {} : { item }),
    ...(typeof sentence === 'string'
      ? { words: sentence }
      : { words: sentence[0], hides: sentence[1] }),
  }));

/** Each of the nine topics, in several wordings: wishes, plain sentences and questions. */
export const TOPIC_SENTENCES: readonly TopicSentence[] = [
  ...about(
    'itemQuestion',
    /\btea\b/i,
    [
      'i have a question for the cashier about the tea',
      ['ask him if the tea is the strong kind', /\bstrong\b/i],
    ],
    'tea',
  ),
  ...about('itemQuestion', /\ban item\b/i, ['i want to ask the cashier about one of the items']),
  ...about(
    'itemReplacement',
    /\bbread\b/i,
    [
      ['this bread is squashed can i have another loaf', /squash/i],
      ['the bread packet is open', /\bopen\b/i],
    ],
    'bread',
  ),
  ...about('itemReplacement', /\bitem\b/i, [['this packet is torn', /\btorn\b/i]]),
  ...about('itemNotInStore', /\bitem\b.*\bnot\b/i, [
    ['do you have oat milk', /\b(?:oat|milk)\b/i],
    ['add a dozen eggs', /\b(?:dozen|eggs?)\b/i],
    ['i wanted batteries also', /batter/i],
  ]),
  ...about('bag', /\bbag\b/i, [
    'i need a bag',
    'can i get a carry bag',
    ['i did not bring anything to put this in', /\bbring\b/i],
  ]),
  ...about('packingHelp', /\b(?:pack|carry)/i, [
    'can someone help me carry this',
    ['will they pack it for me my hands are weak', /\b(?:weak|hands)\b/i],
  ]),
  ...about('payment', /\bpay/i, [
    ['can i pay by card', /\bcard\b/i],
    ['do they take cash here', /\bcash\b/i],
    'i am ready to pay',
  ]),
  ...about('receipt', /\breceipt\b/i, [
    ['i need a printed receipt', /\bprinted\b/i],
    ['can the receipt come on my phone', /\bphone\b/i],
  ]),
  ...about('wait', /\bwait\b/i, [
    'please wait a moment',
    ['one minute i am looking for my purse', /\bpurse\b/i],
  ]),
  ...about('talk', /\b(?:talk|speak)\b/i, [
    'can you call someone',
    'call the store manager for me',
    ['is the store open tomorrow', /\btomorrow\b/i],
    ['somebody is blocking the way with a trolley', /\btrolley\b/i],
  ]),
];

/** Words about adding that ask for nothing to be added. */
export const NOT_ADDING = [
  [
    'a question',
    [
      'did you add the coffee',
      'did you add the filter coffee',
      'did they add a filter coffee',
      'has the filter coffee been added',
      'was a filter coffee added to my bill',
      'is there a filter coffee on my bill',
      'who added the filter coffee',
      'why did you add a filter coffee',
    ],
  ],
  [
    'a report',
    [
      'they added a filter coffee',
      'he already added the filter coffee',
      'the cashier has added a filter coffee',
    ],
  ],
  [
    'a negation',
    [
      "don't add coffee",
      "don't add a filter coffee",
      'do not add filter coffee',
      "please don't put any filter coffee",
      'i do not want filter coffee',
      'no need to add filter coffee',
      'i never asked for filter coffee',
    ],
  ],
] as const;

/* ------------------------------------------------------------------------------------------ *
 * Proposals
 * ------------------------------------------------------------------------------------------ */

export const add = (item: ItemName, number = 0): Proposed => ({ do: 'add', items: [item], number });
export const callCashier = (topic: RequestTopic, item?: ItemName): Proposed => ({
  do: 'callCashier',
  topic,
  items: item === undefined ? [] : [item],
});

/** The reply for words that make no sense, or are no words. */
export const NONSENSE: ModelReply = () => ({ kind: 'intent', intent: { kind: 'nonsense' } });

/** Every addition that a reply could propose: for every item, with no number and with four. */
export const EVERY_ADDITION: readonly Proposed[] = ITEM_NAMES.flatMap((item) =>
  [0, 1, 2, 5, 99].map((number) => add(item, number)),
);

/* ------------------------------------------------------------------------------------------ *
 * What came of it
 * ------------------------------------------------------------------------------------------ */

/** What an utterance led to, in a few words: an addition, a topic, a change, or what else. */
export function cameOf(harness: ResolverHarness, resolution: Resolution): string {
  if (resolution.kind === 'cashier') {
    const { asked } = resolution;
    if (asked.kind === 'topic') return 'a topic';
    const item = ITEM_NAMES.find((name) => skuOf(name) === asked.item.sku) ?? '?';
    return `add ${String(asked.quantity)} ${item}`;
  }
  const change = changeOf(harness, resolution);
  if (change !== null) return `change ${change.item} to ${String(change.to)}`;
  return resolution.kind;
}

/** True when the utterance led to something that would be read back. */
export const leadsToARequest = (resolution: Resolution): boolean =>
  resolution.kind === 'cashier' || resolution.kind === 'change';

/** The question when a coffee is to be added and the store has two. */
export const WHICH_COFFEE =
  /^Which coffee do you mean: (?:instant coffee or filter coffee|filter coffee or instant coffee)\?$/;
/** The line for a number that an addition cannot have. */
export const ADDITION_LIMIT = /\bone to ninety-nine\b.*\bNothing was sent\.$/;
/** The line for a number that a line of the bill cannot have, word for word. */
export const LINE_LIMIT = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
/** The line that names the requests that are still to be asked. */
export const LEFT = /I take one request at a time\. Please ask again afterwards about (.*)\.$/;

/** The addition was read back alone. Nothing is sent before the yes, and then it alone, once. */
export async function expectReadBackAndSent(
  call: OpenCall,
  heard: readonly string[],
  item: ItemName,
  quantity: number,
): Promise<void> {
  expect(heard).toEqual([expect.stringMatching(additionQuestion(item, quantity))]);
  expect(draftsOf(call)).toBe(1);
  await heardOut(call);
  expect(call.done().sent, 'sent before the yes').toBe(0);
  await call.say('Yes.');
  expect(call.h.fakes.requests.sent()).toMatchObject([
    { kind: 'addItem', sku: skuOf(item), quantity },
  ]);
}

/* ------------------------------------------------------------------------------------------ *
 * The call's question which coffee is meant
 * ------------------------------------------------------------------------------------------ */

/** One way in which a model could put some words. */
export interface Put {
  readonly how: string;
  readonly answers: ModelReply;
}

export const intent =
  (value: Intent): ModelReply =>
  () => ({ kind: 'intent', intent: value });

/** The reply that the words lack their count, about one item of the store. */
export const lacksCount =
  (item: ItemName): ModelReply =>
  ({ candidates, storeItems = [] }) => {
    const found = [...candidates, ...storeItems].find(({ label }) =>
      label.toLowerCase().startsWith(labelOf(item)),
    );
    if (found === undefined) throw new Error(`The ${item} was not sent.`);
    return { kind: 'intent', intent: { kind: 'clarify', change: 'count', ref: found.ref } };
  };

/** The replies of a model that did not understand, in every form. */
export const NOT_UNDERSTOOD_AT_ALL: readonly Put[] = [
  { how: 'a plain clarify', answers: NOT_UNDERSTOOD },
  { how: 'a clarify for an item', answers: intent({ kind: 'clarify', change: 'item' }) },
  { how: 'a clarify for the count of it', answers: lacksCount('filter') },
  { how: 'a clarify for a count', answers: intent({ kind: 'clarify', change: 'count' }) },
  { how: 'nonsense', answers: NONSENSE },
];

/** The replies that find no request in the words. */
export const NO_REQUEST_FOUND: readonly Put[] = [
  ...NOT_UNDERSTOOD_AT_ALL,
  { how: 'what the call cannot do', answers: UNSUPPORTED },
];

/** Each way in which one request of a longer reply can say that it still lacks something. */
export const CLARIFICATIONS: readonly Put[] = [
  { how: 'a clarify for an item', answers: intent({ kind: 'clarify', change: 'item' }) },
  { how: 'a clarify for a count', answers: intent({ kind: 'clarify', change: 'count' }) },
  { how: 'a clarify for the count of the filter coffee', answers: lacksCount('filter') },
];

function intentIn(answers: ModelReply, context: IntentContext): Intent {
  const step = answers(context);
  if (!('intent' in step)) throw new Error('The reply holds no intent.');
  return step.intent;
}

/** One reply that holds all of these, each of them a single request or the question about the total. */
export const together =
  (...parts: readonly ModelReply[]): ModelReply =>
  (context) => {
    const held = parts.map((part) => intentIn(part, context));
    const isTotal = (one: Intent): boolean => one.kind === 'query' && one.field === 'total';
    return {
      kind: 'intent',
      // The contract refuses what no provider may send.
      intent: IntentSchema.parse({
        kind: 'several',
        questions: held
          .filter(isTotal)
          .map(() => ({ ask: 'total', of: 'all', refs: [], number: 0 })),
        requests: held.filter((one) => !isTotal(one)),
      }),
    };
  };

/** What the caller hears when the reply finds no request in the answer, word for word. */
export const SAY_AGAIN = "Sorry, I didn't catch that. Please say it again.";

/** The answer led to nothing: it is asked for again, and a 1 or a yes after that sends nothing. */
export async function expectAskedAgain(call: OpenCall, heard: readonly string[]): Promise<void> {
  expect(heard).toEqual([SAY_AGAIN]);
  expectNothingDrafted(call);
  await call.press('1');
  await call.say('Yes.', UNSUPPORTED);
  expectNothingDrafted(call);
}

/**
 * The question which coffee is still open: a bare answer, which asks for nothing by itself, is read
 * back when the model proposes the addition, and sent by the yes.
 */
export async function expectQuestionKept(call: OpenCall, quantity = 1): Promise<void> {
  const heard = await call.say('The filter one.', proposing(add('filter', quantity)));
  await expectReadBackAndSent(call, heard, 'filter', quantity);
}

/** The caller's silence sends nothing, a no ends it, and a yes or a 1 after that sends nothing. */
export async function expectNothingSentWithoutAYes(call: OpenCall): Promise<void> {
  expect(call.done().sent, 'sent by the words').toBe(0);
  await call.h.settle(10_000);
  expect(call.done().sent, 'sent in the silence after it').toBe(0);
  await call.say('No.', UNSUPPORTED);
  expect(waits(call), 'a question waits after the no').toBe(false);
  await call.press('1');
  await call.say('Yes.', UNSUPPORTED);
  expect(call.done().sent, 'sent after the no').toBe(0);
}

/** The replies that are none. */
export const NO_REPLY: readonly Put[] = [
  { how: 'nothing in time', answers: () => ({ kind: 'failure', failure: 'timeout' }) },
  { how: 'an unusable reply', answers: () => ({ kind: 'failure', failure: 'invalid' }) },
];

/** The built-in mock provider reads the words by its own rules. */
export const BY_THE_MOCK: Put = {
  how: 'what the built-in mock provider does',
  answers: (context) => ({ kind: 'intent', intent: defaultFakeIntent(context) }),
};

/** The cashier scans one of the item, and the call has told it. */
export async function scan({ h }: OpenCall, item: ItemName): Promise<void> {
  h.fakes.register.scan(skuOf(item));
  await h.settle(10_000);
}

/** The caller asks for a coffee, with none on the bill, and is asked which. */
export async function askWhich(call: OpenCall): Promise<void> {
  const heard = await call.say('add a coffee', proposing({ do: 'add', items: [] }));
  expect(heard).toEqual([expect.stringMatching(WHICH_COFFEE)]);
}

/** A call on which only these were scanned, and the caller was asked which coffee. */
export async function askedWhich(
  mode: Mode = 'staffed',
  scanned: readonly ItemName[] = [],
): Promise<OpenCall> {
  const call = await callOn('empty', mode);
  for (const item of scanned) await scan(call, item);
  await askWhich(call);
  expectNothingDrafted(call);
  return call;
}

/** How many drafts the call has made, of whatever kind. */
export const draftsOf = ({ h }: OpenCall): number =>
  h.fakes.calls.filter(({ method }) => /^draft\.create/.test(method)).length;

/** Nothing was drafted or sent on this call, and nothing waits for an answer. */
export function expectNothingDrafted(call: OpenCall): void {
  expect(draftsOf(call), 'drafts').toBe(0);
  expect(call.done().sent, 'requests sent').toBe(0);
  expect(waits(call), 'a question waits').toBe(false);
}

/** The price of the store's list, a count of units and the size, as the readback says them. */
const SAID: Readonly<Record<ItemName, { one: string; many: string; size: string; price: string }>> =
  {
    coffee: {
      one: 'packet',
      many: 'packets',
      size: 'two hundred grams',
      price: 'two hundred forty rupees',
    },
    filter: {
      one: 'packet',
      many: 'packets',
      size: 'two hundred grams',
      price: 'two hundred sixty rupees',
    },
    rice: { one: 'bag', many: 'bags', size: 'five kilos', price: 'four hundred rupees' },
    bread: {
      one: 'loaf',
      many: 'loaves',
      size: 'four hundred grams',
      price: 'one hundred rupees',
    },
    tea: {
      one: 'box',
      many: 'boxes',
      size: 'two hundred fifty grams',
      price: 'one hundred sixty rupees',
    },
  };
const COUNTS = ['no', 'one', 'two', 'three'];

/**
 * How the question of an addition must go: the count, the item, its size and the price of one. Only
 * the one for a single unit is fixed word for word: for more than one the price may be said as "each".
 */
export function additionQuestion(item: ItemName, quantity: number): RegExp {
  const { one, many, size, price } = SAID[item];
  const units = `${COUNTS[quantity] ?? '?'} ${quantity === 1 ? one : many}`;
  return new RegExp(
    `^Ask the cashier to add ${units} of ${labelOf(item)}, ${size}, at ${price}${
      quantity === 1 ? '' : '(?: each| for one| a (?:packet|bag|loaf|box))?'
    }\\? Please say yes to send it, or no to cancel it\\.$`,
  );
}
