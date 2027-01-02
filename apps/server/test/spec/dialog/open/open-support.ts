import { readFileSync } from 'node:fs';

import type { OpenAsk, QuestionScope, Sku } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { IntentContext } from '../../../../src/ai/index.js';
import {
  intentOfReply,
  type ReplyQuestion,
  type ReplyRequest,
} from '../../../../src/ai/live/reply.js';
import type { BasketView, OpenQuestion } from '../../../../src/services/facade.js';
import type { Beside, Resolution } from '../../../../src/voice/dialog/types.js';
import { openAnswer, queryAnswer } from '../../../../src/voice/templates/query/index.js';
import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';
import { wholeWords } from '../queries/spoken.js';
import {
  createResolverHarness,
  isRemoval,
  type ModelReply,
  type ResolverHarness,
} from '../resolve/resolver-harness.js';

/*
 * What the tests of this folder share: the bill as the fixture gives it with sums worked out here,
 * the replies of a language model in the form it fills in, and what an utterance came to in a shape
 * that can be compared. Nothing here takes a fact from the code under test.
 */

/* ------------------------------------------------------------------------------------------ *
 * The fixture, and sums over it
 * ------------------------------------------------------------------------------------------ */

interface FixtureItem {
  readonly sku: Sku;
  readonly name: string;
  readonly unitPricePaise: number;
}

interface Fixture {
  readonly catalog: readonly FixtureItem[];
  readonly offers: readonly { readonly sku: Sku; readonly discountPaise: number }[];
  readonly sampleLines: readonly { readonly sku: Sku; readonly quantity: number }[];
}

const FIXTURE = JSON.parse(
  readFileSync(new URL('../../../../../../fixtures/basket.json', import.meta.url), 'utf8'),
) as Fixture;

/** The items by the names the tests use. */
export type ItemName = 'coffee' | 'rice' | 'bread' | 'tea' | 'filter';

const LABEL: Readonly<Record<ItemName, string>> = {
  coffee: 'instant coffee',
  rice: 'rice',
  bread: 'bread',
  tea: 'tea',
  filter: 'filter coffee',
};

export const ITEM_NAMES: readonly ItemName[] = ['coffee', 'rice', 'bread', 'tea', 'filter'];

function fixtureItem(name: ItemName): FixtureItem {
  const item = FIXTURE.catalog.find((entry) => entry.name.toLowerCase() === LABEL[name]);
  if (item === undefined) throw new Error(`The fixture has no ${name}.`);
  return item;
}

export const skuOf = (name: ItemName): Sku => fixtureItem(name).sku;
/** The name the call speaks for an item. */
export const labelOf = (name: ItemName): string => LABEL[name];
/** The price of one unit. */
export const unit = (name: ItemName): number => fixtureItem(name).unitPricePaise;
/** What the store's offer takes off a line of the item; 0 when it has none. */
export const offer = (name: ItemName): number =>
  FIXTURE.offers.find((entry) => entry.sku === skuOf(name))?.discountPaise ?? 0;

/** How many of each item are on the bill, and what is taken off its line. */
export type Bill = Readonly<Partial<Record<ItemName, { quantity: number; off: number }>>>;

export const BILLS = {
  /** The sample of the fixture. */
  sample: billOf({}),
  /** The sample, with the store's offer already on the rice. */
  riceOff: billOf({ rice: { quantity: 1, off: offer('rice') } }),
  /** The sample, with the bread scanned and then taken off. */
  breadGone: billOf({ bread: { quantity: 0, off: 0 } }),
  /** The sample without the one item that has an offer. */
  noOffer: billOf({ rice: undefined }),
  /** The sample, with the other coffee too. */
  bothCoffees: billOf({ filter: { quantity: 1, off: 0 } }),
} as const satisfies Record<string, Bill>;
export type BillName = keyof typeof BILLS;

function billOf(changes: Partial<Record<ItemName, { quantity: number; off: number }>>): Bill {
  const sample = Object.fromEntries(
    ITEM_NAMES.flatMap((name) => {
      const line = FIXTURE.sampleLines.find(({ sku }) => sku === skuOf(name));
      return line === undefined ? [] : [[name, { quantity: line.quantity, off: 0 }]];
    }),
  ) as Bill;
  return { ...sample, ...changes };
}

export const quantity = (bill: Bill, name: ItemName): number => bill[name]?.quantity ?? 0;
export const linePrice = (bill: Bill, name: ItemName): number =>
  quantity(bill, name) * unit(name) - (bill[name]?.off ?? 0);
export const total = (bill: Bill): number =>
  ITEM_NAMES.reduce((sum, name) => sum + linePrice(bill, name), 0);
/** The bill with one line changed: another quantity, or another amount off. */
export function having(bill: Bill, name: ItemName, change: { quantity?: number; off?: number }) {
  const off = change.quantity === 0 ? 0 : (change.off ?? bill[name]?.off ?? 0);
  return { ...bill, [name]: { quantity: change.quantity ?? quantity(bill, name), off } };
}
export const onBill = (bill: Bill): ItemName[] =>
  ITEM_NAMES.filter((name) => quantity(bill, name) > 0);

/** A resolver over one of the bills. A removed line is scanned first and then taken off. */
export function harnessWith(name: BillName): ResolverHarness {
  const bill: Bill = BILLS[name];
  const lines = ITEM_NAMES.flatMap((item): FakeLineSeed[] => {
    const line = bill[item];
    return line === undefined ? [] : [{ sku: skuOf(item), quantity: Math.max(line.quantity, 1) }];
  });
  const harness = createResolverHarness({ lines });
  for (const item of ITEM_NAMES) {
    const line = bill[item];
    if (line === undefined) continue;
    if (line.off > 0) harness.facades.register.setDiscount(skuOf(item), line.off);
    if (line.quantity === 0) harness.facades.register.setQuantity(skuOf(item), 0);
  }
  expect(harness.basket().totalPaise, 'the bill of the test and the fake register agree').toBe(
    total(bill),
  );
  return harness;
}

/* ------------------------------------------------------------------------------------------ *
 * Replies of the language model
 * ------------------------------------------------------------------------------------------ */

/** One question of a reply. The scope is `named` when items are given, and `all` otherwise. */
export interface Asked {
  readonly ask: OpenAsk;
  readonly of?: QuestionScope;
  readonly items?: readonly ItemName[];
  readonly number?: number;
}

/** One request of a reply. Only a call for the cashier has a topic. */
export interface Proposed {
  readonly do: ReplyRequest['do'];
  readonly topic?: ReplyRequest['topic'];
  readonly items: readonly ItemName[];
  readonly number?: number;
}

function refOf(context: IntentContext, name: ItemName): string {
  const pattern = wholeWords(LABEL[name]);
  const found = [...context.candidates, ...(context.storeItems ?? [])].find(({ label }) =>
    pattern.test(label),
  );
  if (found === undefined) throw new Error(`The ${name} was not sent.`);
  return found.ref;
}

const scopeOf = ({ of, items }: Asked): QuestionScope =>
  of ?? (items === undefined ? 'all' : 'named');

/** The reply that fills in these questions and requests, as the form of the provider has them. */
export function reply(questions: readonly Asked[], requests: readonly Proposed[] = []): ModelReply {
  return (context) => {
    const refs = (items: readonly ItemName[] = []) => items.map((item) => refOf(context, item));
    const intent = intentOfReply({
      intent: {
        kind: 'asks',
        questions: questions.map((asked): ReplyQuestion => ({
          ask: asked.ask,
          of: scopeOf(asked),
          items: refs(asked.items),
          number: asked.number ?? 0,
        })),
        requests: requests.map((request): ReplyRequest => ({
          do: request.do,
          topic: request.topic ?? 'none',
          items: refs(request.items),
          number: request.number ?? 0,
        })),
      },
    });
    return intent === 'invalid'
      ? { kind: 'failure', failure: 'invalid' }
      : { kind: 'intent', intent };
  };
}

export const proposing = (...requests: readonly Proposed[]): ModelReply => reply([], requests);

/* ------------------------------------------------------------------------------------------ *
 * What an utterance came to
 * ------------------------------------------------------------------------------------------ */

/** A question in one shape, whichever way it was resolved. */
export interface AskedFor {
  readonly ask: OpenAsk;
  readonly of: QuestionScope;
  readonly items: readonly Sku[];
  readonly number: number;
}

const plainly = (questions: readonly OpenQuestion[]): AskedFor[] =>
  questions.map(({ ask, of, items, number }) => ({
    ask,
    of,
    items: items.map(({ sku }) => sku),
    number,
  }));

/** The questions a reply holds, as the caller should have them answered. */
export const wanted = (questions: readonly Asked[]): AskedFor[] =>
  questions.map((asked) => ({
    ask: asked.ask,
    of: scopeOf(asked),
    items: (asked.items ?? []).map(skuOf),
    number: asked.number ?? 0,
  }));

/** The questions that will be answered, in order; null when the words led to anything else. */
export function questionsOf(harness: ResolverHarness, resolution: Resolution): AskedFor[] | null {
  const about = (ask: OpenAsk, of: QuestionScope, items: readonly Sku[] = []): AskedFor[] => [
    { ask, of, items, number: 0 },
  ];
  if (resolution.kind === 'status') return about('status', 'all');
  if (resolution.kind === 'questions') return plainly(resolution.questions);
  if (resolution.kind !== 'query') return null;
  const { field, lineId } = resolution.question;
  if (field === 'repeats') return about('quantity', 'several');
  if (lineId === undefined) return about(field, 'all');
  const line = harness.basket().lines.find((entry) => entry.lineId === lineId);
  if (line === undefined) throw new Error('The question is about a line that is not on the bill.');
  return about(field, 'named', [line.item.sku]);
}

export interface Answers {
  /** What the call says for this resolution. */
  readonly said: string;
  /** The same questions, each worded as an open question. */
  readonly open: string;
}

const itemKeys = (view: BasketView, skus: readonly Sku[]) =>
  view.available
    ? skus.map((sku) => {
        const item = view.catalog.find((entry) => entry.sku === sku);
        if (item === undefined) throw new Error(`The catalog has no ${sku}.`);
        return { sku, variant: item.variant };
      })
    : [];

/** An open question of the facade, from the short form. */
export function openQuestion(view: BasketView, asked: AskedFor): OpenQuestion {
  return {
    ask: asked.ask,
    of: asked.of,
    items: itemKeys(view, asked.items),
    number: asked.number,
  };
}

export function answersTo(harness: ResolverHarness, resolution: Resolution): Answers {
  const view = harness.basket();
  const open = (questionsOf(harness, resolution) ?? [])
    .map((asked) => openAnswer(view, openQuestion(view, asked), null).text)
    .join(' ');
  const said = resolution.kind === 'query' ? queryAnswer(view, resolution.question) : open;
  return { said, open };
}

/** What a change does to a line: the quantity that should remain, or the review it asks for. */
export interface Effect {
  readonly item: ItemName;
  readonly to: number | 'price' | 'discount';
}

const nameOfSku = (sku: Sku): ItemName => {
  const name = ITEM_NAMES.find((entry) => skuOf(entry) === sku);
  if (name === undefined) throw new Error(`The tests know no ${sku}.`);
  return name;
};

/** The change that will be read back, or null when there is none. */
export function changeOf(harness: ResolverHarness, resolution: Resolution): Effect | null {
  if (resolution.kind !== 'change') return null;
  const { lineId, proposal } = resolution.change;
  const line = harness.basket().lines.find((entry) => entry.lineId === lineId);
  if (line === undefined) throw new Error('The change is about a line that is not on the bill.');
  const item = nameOfSku(line.item.sku);
  if (isRemoval(proposal)) return { item, to: 0 };
  if (proposal.kind === 'setQuantity') return { item, to: proposal.quantity };
  return { item, to: proposal.kind === 'priceReview' ? 'price' : 'discount' };
}

/** What a proposed request does to the bill as it stands. */
export function effectOf(bill: Bill, proposed: Proposed): Effect {
  const [item] = proposed.items;
  if (item === undefined) throw new Error('The request names no item.');
  const number = proposed.number ?? 0;
  switch (proposed.do) {
    case 'remove':
      return { item, to: 0 };
    case 'setQuantity':
      return { item, to: number };
    case 'changeQuantity':
      return { item, to: quantity(bill, item) + number };
    case 'checkPrice':
      return { item, to: 'price' };
    case 'checkDiscount':
      return { item, to: 'discount' };
    case 'add':
      // No number said is one unit.
      return { item, to: quantity(bill, item) + (number === 0 ? 1 : number) };
    case 'callCashier':
      throw new Error('A call for the cashier changes nothing on the bill.');
  }
}

export const sameEffect = (one: Effect | null, other: Effect | null): boolean =>
  one?.item === other?.item && one?.to === other?.to;

export const besideOf = (resolution: Resolution): Beside | undefined =>
  'beside' in resolution ? resolution.beside : undefined;

/** What else the sentence held, in the short form. */
export function besidePlainly(resolution: Resolution) {
  const beside = besideOf(resolution);
  return {
    questions: plainly(beside?.questions ?? []),
    more: beside?.more ?? false,
    left: (beside?.left ?? []).map(({ what, item }) => ({
      what,
      item: item === null ? null : nameOfSku(item.sku),
    })),
  };
}

/**
 * Every request that a reply could propose for one item: a removal, both reviews, five quantities
 * and four changes.
 */
export function proposalsFor(item: ItemName): Proposed[] {
  const items = [item];
  return [
    { do: 'remove', items },
    { do: 'checkPrice', items },
    { do: 'checkDiscount', items },
    ...[0, 1, 2, 3, 5].map((number): Proposed => ({ do: 'setQuantity', items, number })),
    ...[-2, -1, 1, 2].map((number): Proposed => ({ do: 'changeQuantity', items, number })),
  ];
}

export const EVERY_PROPOSAL: readonly Proposed[] = ITEM_NAMES.flatMap(proposalsFor);

/** A proposal in a few words, for the message of a failure. */
export const inShort = ({ do: action, items, number }: Proposed): string =>
  `${action} ${items.join('+')}${number === undefined ? '' : ` ${String(number)}`}`;

/** What came of an utterance, in a few words, for the message of a failure. */
export function cameTo(harness: ResolverHarness, resolution: Resolution): string {
  const change = changeOf(harness, resolution);
  if (change !== null) return `change ${change.item} to ${String(change.to)}`;
  if (resolution.kind === 'refuse' || resolution.kind === 'recover') {
    return `${resolution.kind} ${resolution.reason}`;
  }
  if (resolution.kind === 'clarify') return `clarify ${resolution.question.kind}`;
  return resolution.kind;
}

/** Says the words to a call that has heard nothing yet, with this reply, and gives what came. */
export async function sayAfresh(
  harness: ResolverHarness,
  words: string,
  modelReply: ModelReply,
): Promise<Resolution> {
  harness.resolver.reset();
  harness.model(words, modelReply);
  return harness.say(words);
}

/** Every proposal that led to a change for these words, with the change: none may. */
export async function changesFrom(
  harness: ResolverHarness,
  words: string,
  proposals: readonly Proposed[] = EVERY_PROPOSAL,
): Promise<string[]> {
  const changes: string[] = [];
  for (const proposed of proposals) {
    const resolution = await sayAfresh(harness, words, proposing(proposed));
    if (resolution.kind === 'change') {
      changes.push(`${inShort(proposed)} -> ${cameTo(harness, resolution)}`);
    }
  }
  return changes;
}

/* ------------------------------------------------------------------------------------------ *
 * Amounts in what is said
 * ------------------------------------------------------------------------------------------ */

const UNITS =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const SCALES: Readonly<Record<string, number>> = { thousand: 1e3, lakh: 1e5, crore: 1e7 };

/** The number a row of number words stands for, by Indian numbering. */
function valueOf(words: readonly string[]): number {
  let sum = 0;
  let group = 0;
  for (const word of words) {
    const scale = SCALES[word];
    if (scale !== undefined) {
      sum += group * scale;
      group = 0;
    } else if (word === 'hundred') group *= 100;
    else if (UNITS.includes(word)) group += UNITS.indexOf(word);
    else group += (TENS.indexOf(word) + 2) * 10;
  }
  return sum + group;
}

const isNumberWord = (word: string): boolean =>
  UNITS.includes(word) || TENS.includes(word) || word === 'hundred' || word in SCALES;

/** Every amount of money in a text, in paise, in the order said. */
export function amountsIn(text: string): number[] {
  const amounts: number[] = [];
  let row: string[] = [];
  for (const [word] of text.toLowerCase().matchAll(/[a-z]+|[^a-z\s]/g)) {
    if (isNumberWord(word)) {
      row.push(word);
      continue;
    }
    if (row.length > 0 && /^rupees?$/.test(word)) amounts.push(valueOf(row) * 100);
    if (row.length > 0 && /^(?:paise|paisa)$/.test(word)) amounts.push(valueOf(row));
    row = [];
  }
  return amounts;
}

/** Fails unless the text states each of these amounts, and no other but those it may add. */
export function expectAmounts(
  text: string,
  says: readonly number[],
  may: readonly number[] = [],
): void {
  const said = amountsIn(text);
  expect(text, 'amounts are said in words').not.toMatch(/₹|\brs\b|\d+ rupees/i);
  for (const amount of says)
    expect(said, `${String(amount)} paise is said in: ${text}`).toContain(amount);
  const others = said.filter((amount) => !says.includes(amount) && !may.includes(amount));
  expect(others, `amounts that are not asked for or not true, in: ${text}`).toEqual([]);
}

/* ------------------------------------------------------------------------------------------ *
 * Words that say how a fact stands
 * ------------------------------------------------------------------------------------------ */

/** An offer that is told as one the bill does not have yet. */
export const NOT_ON_BILL_YET = /\bnot on (?:the|your) bill yet\b/i;
/** Words that say an amount was taken off, which an offer alone never does. */
export const TAKEN_OFF =
  /\b(?:applied|discount of|has been taken off|was taken off|is taken off|you saved?|less a discount)\b/i;
export const WOULD_BE = /\bwould be\b/i;
export const NOT_CHANGED = /\bbill (?:has not|hasn[’']t|is not|isn[’']t) changed\b/i;
export const NO_SUCH_DATA = /\b(?:don[’']t|do not) have (?:that|this) information\b/i;
