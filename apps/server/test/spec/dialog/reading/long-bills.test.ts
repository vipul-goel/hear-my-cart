import { LineIdSchema, SkuSchema } from '@hear-my-cart/contracts';
import { toPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import type { LineFacts } from '../../../../src/services/facade.js';
import {
  conversationHarness,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import { amountsIn, labelOf, skuOf } from '../open/open-support.js';
import { names } from '../queries/spoken.js';

/*
 * Bills that are longer than the store of the fixture can make them, read aloud on a whole call
 * (docs/TEST_PLAN.md, T05; docs/FEATURES.md, F03). The bill that the call sees gets made-up items
 * behind its own. Whether they were there at the start or all come with one write: each is told, by
 * name and price, and none twice.
 */

const SHALL_I_GO_ON = 'Shall I go on?';
/** Long enough for any bill here to be read to its end. */
const ALL_MS = 15 * 60_000;

const ONES = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
/** Forty made-up names, no one of which is a part of another. */
const GOODS = ['plum', 'mint', 'corn', 'kale', 'figs'].flatMap((name) =>
  ONES.map((one) => `${name} of kind ${one}`),
);
/** Each has a price of its own, in paise: 101 rupees, 102 rupees and so on. */
const priceOf = (name: string): number => (101 + GOODS.indexOf(name)) * 100;

function paise(amount: number) {
  const made = toPaise(amount);
  if (!made.ok) throw new Error('Not an amount.');
  return made.value;
}

/** From now on so many made-up items stand on the bill, one of each. */
function put({ fakes: { query } }: ConversationHarness, count: number): void {
  const real = query.view.bind(query);
  query.view = () => {
    const view = real();
    const [pattern] = view.available ? view.lines : [];
    if (!view.available || pattern === undefined) return view;
    const added = GOODS.slice(0, count).map((name, at): LineFacts => ({
      ...pattern,
      lineId: LineIdSchema.parse(`line-${String(at)}`),
      item: { ...pattern.item, sku: SkuSchema.parse(`SKU-${String(at)}`), name, spokenName: name },
      quantity: 1,
      unitPricePaise: paise(priceOf(name)),
      linePricePaise: paise(priceOf(name)),
      discountPaise: paise(0),
      hasOffer: false,
    }));
    const sum = added.reduce((all, { linePricePaise }) => all + (linePricePaise ?? 0), 0);
    return {
      ...view,
      lines: [...view.lines, ...added],
      totalPaise: paise((view.totalPaise ?? 0) + sum),
      catalog: [...view.catalog, ...added.map(({ item }) => item)],
    };
  };
}

/** A call that is linked to a lane whose bill has so many made-up items from the start. */
async function linkedTo(count: number): Promise<ConversationHarness> {
  const h = conversationHarness({ start: 'linked', reads: true, spokenOnBasket: true });
  await h.settle();
  put(h, count);
  h.press('2');
  await h.settle();
  return h;
}

/** Every made-up item that was told, in order, with the price that stands next after its name. */
function told(lines: readonly string[]): string[] {
  return lines.flatMap((line) =>
    line.split(/(?<=\.) |, and |, (?=[a-z]+ of kind)/u).flatMap((part) =>
      GOODS.filter((name) => names(part, name)).map((name) => {
        expect(amountsIn(part), `the price of ${name} in: ${part}`).toContain(priceOf(name));
        return name;
      }),
    ),
  );
}

const count = (lines: readonly string[], what: string): number =>
  lines.filter((line) => line.includes(what)).length;

describe('[T05][F03] a bill of more than forty different items', () => {
  it('[T05][F03] there at the start: after six the call asks whether to go on, and with no answer every item is heard, once', async () => {
    const h = await linkedTo(GOODS.length);
    await h.settle(ALL_MS);
    const said = h.said();
    expect(count(said, SHALL_I_GO_ON), said.join('\n')).toBeGreaterThan(0);
    expect(told(said).sort(), said.join('\n')).toEqual([...GOODS].sort());
    expect(count(said, 'Your current total is')).toBe(1);
  });

  it('[T05][F03] a clear no leaves out the rest, and the total follows; "what did I miss" tells what was left out', async () => {
    const h = await linkedTo(12);
    for (let ms = 0; count(h.said(), SHALL_I_GO_ON) === 0; ms += 500) {
      if (ms > ALL_MS) throw new Error('The call does not ask whether to go on.');
      await h.settle(500);
    }
    const before = told(h.said());
    expect(before.length).toBeLessThan(12);
    // The question is heard to its end: what a line said counts as told only once it is over.
    const asking = h.said().at(-1) ?? '';
    await h.settle(2_000 + asking.split(' ').length * 450);
    await h.utter('No.');
    await h.settle(60_000);
    expect(told(h.said()), 'nothing more after the no').toEqual(before);
    expect(count(h.said(), 'Your current total is')).toBe(1);
    h.fresh();
    await h.utter('What did I miss?');
    await h.settle(ALL_MS);
    const missed = told(h.fresh());
    expect([...before, ...missed].sort()).toEqual(GOODS.slice(0, 12).sort());
  });

  it('[T05][F03] forty that one write puts on the bill: every one is told, once, and no line is endless', async () => {
    const h = await staffedCall({ reads: true });
    await h.settle(60_000);
    h.fresh();
    put(h, GOODS.length);
    h.fakes.register.scan(skuOf('tea'));
    await h.settle(ALL_MS);
    const said = h.fresh();
    expect(told(said).sort(), said.join('\n')).toEqual([...GOODS].sort());
    for (const line of said) expect(told([line]).length, line).toBeLessThanOrEqual(4);
    expect(
      said.filter((line) => names(line, labelOf('tea'))),
      'the scan among them',
    ).toHaveLength(1);
  });
});
