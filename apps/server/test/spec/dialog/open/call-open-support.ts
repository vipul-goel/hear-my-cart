import { readFileSync } from 'node:fs';

import { LineIdSchema, SkuSchema, type Request, type Sku } from '@hear-my-cart/contracts';
import { toPaise } from '@hear-my-cart/domain/money';
import { expect } from 'vitest';

import type { LineFacts } from '../../../../src/services/facade.js';
import { lineChange } from '../../../../src/services/requests/test-support.js';
import {
  soloCall,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { scriptModel, type CallModel, type ModelReply } from '../conversation/call-support.js';
import { arm, pendingOf, readingInFlight } from '../conversation/question-back-support.js';
import { names } from '../queries/spoken.js';
import {
  BILLS,
  ITEM_NAMES,
  amountsIn,
  effectOf,
  expectAmounts,
  labelOf,
  quantity,
  skuOf,
  type Bill,
  type BillName,
  type ItemName,
  type Proposed,
} from './open-support.js';
import type { QuestionSentence } from './question-sentences.js';

/*
 * Whole calls over open questions and requests: the real call session, consent gate, dialog and
 * resolver, over fake facades, a scripted model and a fake clock. The words that the caller must
 * hear are put together here from the documents and the fixture.
 */

export type Mode = 'staffed' | 'solo';
export const MODES: readonly Mode[] = ['staffed', 'solo'];

/** Long enough for an answer to be said, and shorter than the silence that brings a reminder. */
export const ANSWER_MS = 2_000;

/* ------------------------------------------------------------------------------------------ *
 * The call
 * ------------------------------------------------------------------------------------------ */

export interface OpenCall {
  readonly h: ConversationHarness;
  readonly model: CallModel;
  /** The caller says this as on a phone. Gives what is heard for it. */
  say(words: string, reply?: ModelReply, ms?: number): Promise<string[]>;
  press(keys: string, ms?: number): Promise<string[]>;
  /** How many requests were drafted, sent and withdrawn on this call so far. */
  done(): { readonly drafted: number; readonly sent: number; readonly withdrawn: number };
}

export const NOTHING_DONE = { drafted: 0, sent: 0, withdrawn: 0 } as const;

export async function callOn(name: BillName | 'empty', mode: Mode = 'staffed'): Promise<OpenCall> {
  const bill: Bill = name === 'empty' ? {} : BILLS[name];
  const lines = ITEM_NAMES.flatMap((item) => {
    const line = bill[item];
    return line === undefined
      ? []
      : [
          {
            sku: skuOf(item),
            quantity: Math.max(line.quantity, 1),
            discountPaise: paise(line.off),
          },
        ];
  });
  const h = await (mode === 'staffed' ? staffedCall({ lines }) : soloCall({ lines }));
  const model = scriptModel(h);
  for (const item of ITEM_NAMES) {
    if (bill[item]?.quantity === 0) h.fakes.register.setQuantity(skuOf(item), 0);
  }
  await h.settle(ANSWER_MS);
  h.fresh();
  const count = (method: string) => h.fakes.calls.filter((call) => call.method === method).length;
  return {
    h,
    model,
    async say(words, reply, ms = ANSWER_MS) {
      if (reply !== undefined) model.answer(words, reply);
      h.fresh();
      await h.utter(words);
      await h.settle(ms);
      return h.fresh();
    },
    async press(keys, ms = ANSWER_MS) {
      h.fresh();
      h.press(keys);
      await h.settle(ms);
      return h.fresh();
    },
    done: () => ({
      drafted: count('draft.create'),
      sent: count('request.submit'),
      withdrawn: count('request.withdraw'),
    }),
  };
}

/** The same reply, so many milliseconds later. */
export const after =
  (delayMs: number, reply: ModelReply): ModelReply =>
  (context) => ({ ...reply(context), delayMs });

/** The reply of a model that is sent no items to refer to: it cannot tell what is meant. */
export const ifItCan =
  (reply: ModelReply): ModelReply =>
  (context) => {
    try {
      return reply(context);
    } catch {
      return { kind: 'intent', intent: { kind: 'clarify' } };
    }
  };

export const UNSUPPORTED: ModelReply = () => ({ kind: 'intent', intent: { kind: 'unsupported' } });
export const NOT_UNDERSTOOD: ModelReply = () => ({ kind: 'intent', intent: { kind: 'clarify' } });

function paise(amount: number) {
  const made = toPaise(amount);
  if (!made.ok) throw new Error('Not an amount.');
  return made.value;
}

/* ------------------------------------------------------------------------------------------ *
 * What is heard
 * ------------------------------------------------------------------------------------------ */

/** Fails unless the text states what the sentence asks about, over the bill it names. */
export function expectAnswer(sentence: QuestionSentence, text: string): void {
  const { says = [], may = [], like = [], unlike = [], names: named = [], without = [] } = sentence;
  expectAmounts(text, says, may);
  for (const item of named) {
    expect(names(text, labelOf(item)), `${item} is named in: ${text}`).toBe(true);
  }
  for (const item of without) {
    expect(names(text, labelOf(item)), `${item} is not named in: ${text}`).toBe(false);
  }
  for (const pattern of like) expect(text).toMatch(pattern);
  for (const pattern of unlike) expect(text).not.toMatch(pattern);
}

interface Spoken {
  readonly sku: Sku;
  readonly name: string;
  readonly size: string;
  readonly unit: string;
  readonly unitPlural: string;
}
const { catalog } = JSON.parse(
  readFileSync(new URL('../../../../../../fixtures/basket.json', import.meta.url), 'utf8'),
) as { readonly catalog: readonly Spoken[] };

const COUNTS = ['no', 'one', 'two', 'three', 'four', 'five'];

export const HOW_TO_ANSWER = ' Please say yes to send it, or no to cancel it.';

/** The question that a request is read back with, word for word, without how to answer it. */
export function questionFor(bill: Bill, proposed: Proposed): string {
  const { item, to } = effectOf(bill, proposed);
  const about = catalog.find(({ sku }) => sku === skuOf(item));
  if (about === undefined) throw new Error(`The fixture has no ${item}.`);
  const units = (count: number): string =>
    `${COUNTS[count] ?? '?'} ${count === 1 ? about.unit : about.unitPlural}`;
  const which = `${about.name}, ${about.size} ${about.unit}.`;
  const now = quantity(bill, item);
  if (typeof to === 'string') return `${which} Ask the cashier for a ${to} review of this item?`;
  if (to === 0) {
    return `${which} The bill shows ${units(now)}. Ask the cashier to remove this item from the bill?`;
  }
  return `${which} Ask the cashier to change ${units(now)} to ${COUNTS[to] ?? '?'}?`;
}

export const readbackOf = (bill: Bill, proposed: Proposed): string =>
  `${questionFor(bill, proposed)}${HOW_TO_ANSWER}`;

const KIND_OF = { price: 'priceReview', discount: 'discountReview' } as const;

/** Fails unless exactly this request, and no other, was sent on the call. */
export function expectSentAlone(call: OpenCall, bill: Bill, proposed: Proposed): void {
  const { h } = call;
  const { item, to } = effectOf(bill, proposed);
  expect(call.done().sent, 'requests sent').toBe(1);
  const sent = h.fakes.requests.sent();
  expect(sent).toHaveLength(1);
  const [request] = sent.map(lineChange);
  const kind: Request['kind'] =
    typeof to === 'string' ? KIND_OF[to] : to === 0 ? 'remove' : 'setQuantity';
  expect({
    lineId: request?.lineId,
    kind: request?.kind,
    proposedQuantity: request?.proposedQuantity,
  }).toEqual({
    lineId: h.fakes.register.line(skuOf(item))?.lineId,
    kind,
    proposedQuantity: typeof to === 'string' ? null : to,
  });
}

/** Fails unless this reading waits, and nothing of it was heard to its end yet. */
export function expectReading({ h }: OpenCall, reading: string): void {
  expect(pendingOf(h).state, 'the question is being read').toBe('reading');
  expect(readingInFlight(h)).toBe(reading);
}

/** The reading is heard to its end, and the guard window passes. */
export const heardOut = ({ h }: OpenCall): Promise<void> => arm(h);

export const waits = ({ h }: OpenCall): boolean => h.callSession.gate.pending() !== null;

/** Fails when a line names an item of the store or says an amount of money or a count of units. */
export function expectNoFacts(lines: readonly string[], more: readonly string[] = []): void {
  for (const line of lines) {
    for (const item of [...ITEM_NAMES.map(labelOf), 'coffee', ...more]) {
      expect(names(line, item), `${item} is named in: ${line}`).toBe(false);
    }
    expect(amountsIn(line), line).toEqual([]);
    expect(line).not.toMatch(/\b(?:packets?|loaf|loaves|bags?|box(?:es)?)\b/i);
  }
}

/* ------------------------------------------------------------------------------------------ *
 * A long bill
 * ------------------------------------------------------------------------------------------ */

export const GOODS = ['soap', 'salt', 'sugar', 'milk', 'butter', 'honey', 'jam', 'oats', 'lentils'];
/** What each of the added goods costs, in the order of the list. */
export const priceOfGood = (name: string): number => (GOODS.indexOf(name) + 1) * 1_000;

/**
 * Lengthens the bill that the call sees: behind its own lines stand so many made-up items, one of
 * each. The store of the fixture has five items, and a list goes on only after six.
 */
export function lengthen({ h }: OpenCall, count: number): readonly string[] {
  const goods = GOODS.slice(0, count);
  const { query } = h.fakes;
  const real = query.view.bind(query);
  const sum = goods.reduce((all, name) => all + priceOfGood(name), 0);
  query.view = () => {
    const view = real();
    if (!view.available) return view;
    const [pattern] = view.lines;
    if (pattern === undefined) return view;
    const added = goods.map((name, at): LineFacts => ({
      ...pattern,
      lineId: LineIdSchema.parse(`line-${name}`),
      item: { ...pattern.item, sku: SkuSchema.parse(`SKU-${String(at)}`), name, spokenName: name },
      quantity: 1,
      unitPricePaise: paise(priceOfGood(name)),
      linePricePaise: paise(priceOfGood(name)),
      discountPaise: paise(0),
      hasOffer: false,
    }));
    const store = added.map(({ item, unitPricePaise }) => ({
      item,
      unitPricePaise,
      offerPaise: null,
    }));
    return {
      ...view,
      lines: [...view.lines, ...added],
      totalPaise: paise(view.totalPaise + sum),
      catalog: [...view.catalog, ...added.map(({ item }) => item)],
      store: view.store === null ? null : [...view.store, ...store],
    };
  };
  return goods;
}

/** Every name of the lengthened bill that a text holds, in the order of the bill. */
export const namesIn = (text: string, goods: readonly string[]): string[] =>
  [...ITEM_NAMES.map(labelOf), ...goods].filter((name) => names(text, name));

export const labels = (...items: readonly ItemName[]): string[] => items.map(labelOf);
