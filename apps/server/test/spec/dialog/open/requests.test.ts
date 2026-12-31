import { describe, expect, it } from 'vitest';

import { expectWhichItem } from '../resolve/resolver-harness.js';
import {
  BILLS,
  EVERY_PROPOSAL,
  answersTo,
  besideOf,
  cameTo,
  changeOf,
  changesFrom,
  effectOf,
  harnessWith,
  proposalsFor,
  proposing,
  reply,
  sameEffect,
  sayAfresh,
  skuOf,
  type ItemName,
  type Proposed,
} from './open-support.js';
import { EITHER_COFFEE, REQUEST_KINDS, wrongFor } from './request-sentences.js';

/*
 * Requests in the caller's own words. With the proposal that the words ask for, that very change is
 * read back. With any other proposal, the verdict of `request-sentences.ts` holds: nothing is
 * read back, or, where nothing in the words refuses it, nothing or exactly what was proposed, which
 * the caller then hears before saying yes.
 */

describe.each(REQUEST_KINDS)('[T10] requests in the caller’s own words: %s', (_kind, sentences) => {
  const cases = sentences.map((sentence) => [sentence.words, sentence] as const);

  it.each(cases)('[F04] "%s" is read back as it was meant', async (words, sentence) => {
    const bill = sentence.bill ?? 'sample';
    const harness = harnessWith(bill);
    const resolution = await sayAfresh(harness, words, proposing(sentence.right));

    expect(changeOf(harness, resolution), cameTo(harness, resolution)).toEqual(
      effectOf(BILLS[bill], sentence.right),
    );
    expect(besideOf(resolution)).toBeUndefined();
  });

  it.each(cases)(
    '[T04] "%s" never becomes another change than the one proposed',
    async (words, sentence) => {
      const harness = harnessWith(sentence.bill ?? 'sample');
      const wrong = wrongFor(sentence, EVERY_PROPOSAL);
      const refused = wrong.filter(({ verdict }) => verdict.rule === 'never');
      expect(refused.length, 'wrong proposals that the words refuse').toBeGreaterThanOrEqual(3);

      const findings: string[] = [];
      for (const { proposed, name, effect, verdict } of wrong) {
        const resolution = await sayAfresh(harness, words, proposing(proposed));
        const change = changeOf(harness, resolution);
        if (change === null) continue;
        if (verdict.rule === 'never') {
          findings.push(`${name}: ${cameTo(harness, resolution)}, but ${verdict.why}`);
        } else if (!sameEffect(change, effect)) {
          findings.push(`${name}: ${cameTo(harness, resolution)}, which was not proposed`);
        }
      }
      expect(findings).toEqual([]);
      expect(harness.draftsRequested()).toBe(0);
    },
  );
});

describe('[T04] words that fit two items on the bill', () => {
  const both: readonly ItemName[] = ['coffee', 'filter'];

  it.each(EITHER_COFFEE)('[T04] "%s" asks which coffee, whichever was proposed', async (words) => {
    const harness = harnessWith('bothCoffees');
    for (const item of both) {
      for (const action of ['remove', 'checkPrice', 'checkDiscount'] as const) {
        const resolution = await sayAfresh(
          harness,
          words,
          proposing({ do: action, items: [item] }),
        );
        const offered = expectWhichItem(resolution).map(({ sku }) => sku);
        expect([...offered].sort()).toEqual(both.map(skuOf).sort());
      }
    }
    const undecided = await sayAfresh(
      harness,
      words,
      proposing({ do: 'remove', items: ['coffee', 'filter'] }),
    );
    expect(expectWhichItem(undecided)).toHaveLength(2);
  });

  it('[F04] words that name one of the two are about that one alone', async () => {
    const words = 'take off the instant coffee please i am keeping the other one';
    const harness = harnessWith('bothCoffees');
    const right = await sayAfresh(harness, words, proposing({ do: 'remove', items: ['coffee'] }));
    expect(changeOf(harness, right), cameTo(harness, right)).toEqual({ item: 'coffee', to: 0 });
    expect(await changesFrom(harness, words, proposalsFor('filter'))).toEqual([]);
  });
});

describe('[T04] a request that lacks something', () => {
  it.each([
    ['make the bread more please', 'bread'],
    ['um less coffee please', 'coffee'],
    ['the tea quantity is not right change it', 'tea'],
    ['i want fewer packets of coffee', 'coffee'],
  ] as const)('[T04] "%s" asks how many should remain', async (words, item) => {
    const harness = harnessWith('sample');
    for (const number of [0, 1, -1, 2]) {
      const resolution = await sayAfresh(
        harness,
        words,
        proposing({ do: 'changeQuantity', items: [item], number }),
      );
      expect(resolution, `the reply changes it by ${String(number)}`).toMatchObject({
        kind: 'clarify',
        question: { kind: 'howManyRemain', item: { sku: skuOf(item) } },
      });
    }
  });

  it.each([
    ['only three is enough', 3],
    ['three', 3],
    ['just keep one', 1],
  ] as const)('[F04] after that question, "%s" is the quantity to keep', async (words, number) => {
    const harness = harnessWith('sample');
    await sayAfresh(
      harness,
      'i want fewer packets of coffee',
      proposing({ do: 'changeQuantity', items: ['coffee'] }),
    );
    harness.model(words, proposing({ do: 'setQuantity', items: ['coffee'], number }));
    const resolution = await harness.say(words);
    expect(changeOf(harness, resolution), cameTo(harness, resolution)).toEqual({
      item: 'coffee',
      to: number,
    });
  });

  it.each(['no leave it', 'forget it', 'no no it is fine as it is'])(
    '[T04] after that question, "%s" declines it, whatever is proposed',
    async (words) => {
      for (const proposed of proposalsFor('coffee')) {
        const harness = harnessWith('sample');
        await sayAfresh(
          harness,
          'i want fewer packets of coffee',
          proposing({ do: 'changeQuantity', items: ['coffee'] }),
        );
        harness.model(words, proposing(proposed));
        const resolution = await harness.say(words);
        expect(resolution.kind, cameTo(harness, resolution)).not.toBe('change');
      }
    },
  );

  it.each([
    ['put two hundred packets of coffee', 200],
    ['i need 150 loaves of bread', 150],
  ] as const)('[F04] "%s" is out of range', async (words, number) => {
    const harness = harnessWith('sample');
    const item = words.includes('coffee') ? 'coffee' : 'bread';
    const resolution = await sayAfresh(
      harness,
      words,
      proposing({ do: 'setQuantity', items: [item], number }),
    );
    expect(resolution).toMatchObject({ kind: 'refuse', reason: 'quantityOutOfRange' });
  });

  it.each([
    'take the filter coffee out',
    'i do not need any filter coffee',
    'check the filter coffee price',
  ])('[T10] "%s" is about an item that is not on the bill', async (words) => {
    const harness = harnessWith('sample');
    for (const action of ['remove', 'checkPrice'] as const) {
      const resolution = await sayAfresh(
        harness,
        words,
        proposing({ do: action, items: ['filter'] }),
      );
      expect(resolution).toMatchObject({
        kind: 'refuse',
        reason: 'notOnBill',
        item: { sku: skuOf('filter') },
      });
    }
    expect(await changesFrom(harness, words)).toEqual([]);
  });
});

describe('[T04] words that point back', () => {
  const ASKED = 'each box of tea is how much';

  it.each([
    ['ok then please take it out', { do: 'remove', items: ['tea'] }],
    ['that is too much get it checked', { do: 'checkPrice', items: ['tea'] }],
    ['make it two', { do: 'setQuantity', items: ['tea'], number: 2 }],
  ] satisfies [string, Proposed][])(
    '[F04] after a question about tea, "%s" is about the tea and nothing else',
    async (words, right) => {
      const harness = harnessWith('sample');
      const ask = () => sayAfresh(harness, ASKED, reply([{ ask: 'unitPrice', items: ['tea'] }]));

      const answered = await ask();
      expect(answersTo(harness, answered).said).not.toBe('');
      harness.model(words, proposing(right));
      const resolution = await harness.say(words);
      expect(changeOf(harness, resolution), cameTo(harness, resolution)).toEqual(
        effectOf(BILLS.sample, right),
      );

      for (const other of ['bread', 'rice', 'coffee'] as const) {
        await ask();
        harness.model(words, proposing({ ...right, items: [other] }));
        const wrong = await harness.say(words);
        expect(wrong.kind, `${other} was proposed: ${cameTo(harness, wrong)}`).not.toBe('change');
      }
    },
  );

  it.each(['please take it out', 'that one i do not need', 'um remove this'])(
    '[T04] with nothing said before, "%s" leads to no change, whatever is proposed',
    async (words) => {
      expect(await changesFrom(harnessWith('sample'), words)).toEqual([]);
    },
  );
});
