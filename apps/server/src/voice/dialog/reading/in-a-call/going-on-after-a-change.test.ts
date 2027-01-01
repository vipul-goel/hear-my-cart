import { describe, expect, it } from 'vitest';

import { HOW_TO_CHANGE } from '../../../templates/reading/index.js';
import { COFFEE, TEA } from '../../controller/key-lines-support.js';
import { SHALL_I_GO_ON } from '../../controller/open-answers.js';
import { longCatalog, oneOfEach, skuOf } from '../test-support.js';
import { callThatReads, type CallThatReads } from './test-support.js';

/*
 * The yes to "Shall I go on?" after the first six items, when the bill changed while the question
 * waited (docs/FEATURES.md, F03; docs/TEST_PLAN.md, T05): the yes goes on with what was not told yet,
 * and an item that was told already is told as a change, once. Nothing is lost, and nothing that did
 * not change is said twice.
 */

/** The seventh and the eighth item of the bill, which the question is about, and a ninth. */
const SALT = skuOf('MAD-2');
const HONEY = skuOf('MAD-3');
const OATS = skuOf('MAD-4');

const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const ITEMS = /instant coffee|rice|bread|tea|filter coffee|sugar|salt|honey|oats/giu;
/** The items that the lines name, in the order they name them; the offer on the rice is no item. */
const namedIn = (lines: readonly string[]): string[] =>
  lines.flatMap((line) =>
    [...line.replace(/Rice has an offer.*$/u, '').matchAll(ITEMS)].map(([item]) =>
      item.toLowerCase(),
    ),
  );

/** A staffed call whose first six of eight items were read, and whose question waits. */
async function asking(): Promise<CallThatReads> {
  const call = await callThatReads({ lines: oneOfEach(8), catalog: longCatalog() });
  await call.h.settle(25_000);
  expect(call.fresh().at(-1)).toContain(SHALL_I_GO_ON);
  return call;
}

async function yes(call: CallThatReads): Promise<string[]> {
  await call.h.utter('Yes.');
  return call.heardOut();
}

describe('[F03][T05] the bill changes before the yes to "Shall I go on?"', () => {
  it('[F03] nothing changes: the two items that are left', async () => {
    const call = await asking();
    expect(namedIn(await yes(call))).toEqual(['salt', 'honey']);
  });

  it('[F03][T05] an item that was read is scanned again: the two items that are left, and then that change alone', async () => {
    const call = await asking();
    call.h.fakes.register.scan(TEA);
    const said = await yes(call);
    expect(said[0]).toMatch(/^Salt, .*Honey, .*Your current total is/u);
    expect(said).toContain(TEA_AGAIN);
    expect(namedIn(said)).toEqual(['salt', 'honey', 'tea']);
  });

  it('[F03][T05] the first item is taken off: the two items that are left, and then that it was taken off', async () => {
    const call = await asking();
    call.h.fakes.register.setQuantity(COFFEE, 0);
    const said = await yes(call);
    expect(said[0]).toMatch(/^Salt, .*Honey, /u);
    expect(said.join(' ')).toMatch(/instant coffee was taken off your bill/iu);
    expect(namedIn(said)).toEqual(['salt', 'honey', 'instant coffee']);
  });

  it('[F03][T05] one that was not read is taken off: only the other one', async () => {
    const call = await asking();
    call.h.fakes.register.setQuantity(SALT, 0);
    expect(namedIn(await yes(call))).toEqual(['honey']);
  });

  it('[F03][T05] an item is scanned meanwhile: it comes after the two that are left', async () => {
    const call = await asking();
    call.h.fakes.register.scan(OATS);
    expect(namedIn(await yes(call))).toEqual(['salt', 'honey', 'oats']);
  });

  it('[F03][T05] all of that at once: everything that is new once, and nothing else', async () => {
    const call = await asking();
    const { register } = call.h.fakes;
    register.setQuantity(COFFEE, 0);
    register.scan(OATS);
    register.scan(TEA);
    register.setQuantity(SALT, 0);
    const said = await yes(call);
    expect(namedIn(said)).toEqual(['honey', 'oats', 'tea', 'instant coffee']);
  });

  it('[F03][T05] what was not read is all taken off, and another item changes: the yes is taken, and the change follows', async () => {
    const call = await asking();
    const { register } = call.h.fakes;
    register.scan(TEA);
    register.setQuantity(SALT, 0);
    register.setQuantity(HONEY, 0);
    const total = 'Your current total is one thousand three hundred thirty rupees.';
    expect(await yes(call)).toEqual([
      total,
      TEA_AGAIN,
      // The offer on the rice was not told yet.
      expect.stringMatching(new RegExp(`^${total} Rice has an offer of forty rupees off`, 'u')),
      HOW_TO_CHANGE,
    ]);
  });
});
