import { describe, expect, it } from 'vitest';

import type { IntentContext } from '../../../ai/index.js';
import { openAnswer } from '../../templates/query/index.js';
import type { Resolution } from '../types.js';
import { checkEveryHarness, harness, type Answer, type Harness } from './test-support.js';

/*
 * A question among several whose item the words leave open (docs/FEATURES.md, F02): it is marked so
 * (`OpenQuestion.unclear`), and the caller is asked to name the item. An item that is named and is
 * neither on the bill nor in the store's list stays one that cannot be found, and words that point back
 * to something certain are about that.
 */

checkEveryHarness();

const WHICH = "I'm not sure which item you mean. Please ask about it by name.";
const CANNOT_FIND = "I can't find that item on your bill or in the store's list.";

type Asked = readonly [ask: 'total' | 'unitPrice' | 'offer' | 'size', label?: string];

/** A reply with these questions: about the item of this label, or about none it could find. */
const replying =
  (...asked: readonly Asked[]): Answer =>
  (context: IntentContext) => ({
    kind: 'questions',
    questions: asked.map(([ask, label]) => {
      const all = [...context.candidates, ...(context.storeItems ?? [])];
      const found =
        label === undefined ? undefined : all.find((each) => each.label.startsWith(label));
      if (label !== undefined && found === undefined) throw new Error('expected that item');
      return {
        ask,
        of: ask === 'total' ? 'all' : 'named',
        refs: found === undefined ? [] : [found.ref],
        number: 0,
      };
    }),
  });

const asks = async (h: Harness, words: string, ...asked: readonly Asked[]): Promise<Resolution> => {
  h.answer(replying(...asked));
  return h.say(words);
};

/** What each question of a resolution is about: its items by their keys, or that it is left open. */
function meant(resolution: Resolution): readonly (readonly string[] | 'open')[] {
  if (resolution.kind !== 'questions') throw new Error(`not questions: ${resolution.kind}`);
  return resolution.questions.map(({ items, unclear }) => {
    if (unclear === undefined) return items.map(({ sku }) => sku);
    expect(unclear).toBe(true);
    expect(items, 'an open question names no item').toEqual([]);
    return 'open';
  });
}

/** What the caller hears for each question of a resolution. */
function heard(h: Harness, resolution: Resolution): readonly string[] {
  if (resolution.kind !== 'questions') throw new Error(`not questions: ${resolution.kind}`);
  const view = h.facades.query.view();
  return resolution.questions.map((question) => openAnswer(view, question, null).text);
}

describe('[F02] a question among several whose item the words leave open', () => {
  it('[F02] words that point back to nothing are left open, and the caller is asked for the name', async () => {
    for (const words of [
      "What's my total and is there a deal on it?",
      'What is my total, and is there an offer on that one?',
    ]) {
      const h = harness();
      const resolution = await asks(h, words, ['total'], ['offer']);
      expect(meant(resolution), words).toEqual([[], 'open']);
      expect(heard(h, resolution)[1], words).toBe(WHICH);
    }
  });

  it('[F02] so are words that point back when what was spoken of last are two items', async () => {
    const h = harness();
    await asks(
      h,
      'How much are the rice and the bread?',
      ['unitPrice', 'Rice'],
      ['unitPrice', 'Bread'],
    );
    const resolution = await asks(
      h,
      "What's my total and is there a deal on it?",
      ['total'],
      ['offer'],
    );
    expect(meant(resolution)).toEqual([[], 'open']);
  });

  it('[F02] an item that is named and that nobody knows cannot be found, also where another question points back to it', async () => {
    for (const [words, second] of [
      ["What's my total and how much is the saffron?", 'unitPrice'],
      ['How much is the saffron and is there a deal on it?', 'offer'],
    ] as const) {
      const h = harness();
      const first: Asked = second === 'offer' ? ['unitPrice'] : ['total'];
      const resolution = await asks(h, words, first, [second]);
      expect(meant(resolution).at(-1), words).toEqual([]);
      expect(heard(h, resolution).at(-1), words).toBe(CANNOT_FIND);
    }
  });

  it('[F02] words that point back to one item are about it: on the bill, off it, or named in the same sentence', async () => {
    for (const [before, sku] of [
      ['Rice', 'RIC'],
      ['Filter coffee', 'COF-F'],
    ] as const) {
      const h = harness();
      await asks(h, `What size is the ${before.toLowerCase()}?`, ['size', before]);
      const resolution = await asks(
        h,
        "What's my total and is there a deal on it?",
        ['total'],
        ['offer'],
      );
      expect(meant(resolution), before).toEqual([[], [sku]]);
    }
    const h = harness();
    const words = 'How much is the tea and is there a deal on it?';
    expect(meant(await asks(h, words, ['unitPrice', 'Tea'], ['offer']))).toEqual([
      ['TEA'],
      ['TEA'],
    ]);
  });

  describe('[F02] with an item spoken of before', () => {
    /** The caller has just asked about the rice, and then says this. */
    const afterTheRice = async (words: string, ...asked: readonly Asked[]) => {
      const h = harness();
      await asks(h, 'What size is the rice?', ['size', 'Rice']);
      const resolution = await asks(h, words, ...asked);
      return { resolution, h };
    };

    it('[F02] "it" is the item named in the same sentence, and not the one from before', async () => {
      for (const words of [
        'How much is the tea, and is there a deal on it?',
        'How much is the tea and is there any offer on that?',
        'Is there a deal on it, I mean the tea, and how much is it?',
      ]) {
        const { resolution } = await afterTheRice(words, ['unitPrice', 'Tea'], ['offer']);
        expect(meant(resolution), words).toEqual([['TEA'], ['TEA']]);
      }
      const words = 'How much is the tea, what size is the tea, and is there a deal on it?';
      const three = await afterTheRice(words, ['unitPrice', 'Tea'], ['size', 'Tea'], ['offer']);
      expect(meant(three.resolution)).toEqual([['TEA'], ['TEA'], ['TEA']]);
    });

    it('[F02] a name that no item fits stays one that cannot be found, in every question about it', async () => {
      for (const words of [
        'How much is the saffron, and is there a deal on it?',
        'How much is the saffron and is there an offer on that one?',
      ]) {
        const { resolution, h } = await afterTheRice(words, ['unitPrice'], ['offer']);
        expect(meant(resolution), words).toEqual([[], []]);
        expect(heard(h, resolution), words).toEqual([CANNOT_FIND, CANNOT_FIND]);
      }
      const { resolution } = await afterTheRice(
        'How much is the tea and how much is the saffron?',
        ['unitPrice', 'Tea'],
        ['unitPrice'],
      );
      expect(meant(resolution)).toEqual([['TEA'], []]);
    });

    it('[F02] the words of a question are no names: the only item named is the one both questions are about', async () => {
      const tea: readonly (readonly [words: string, first: Asked, second: Asked])[] = [
        ['Is there a deal on the tea, and how much is it?', ['offer', 'Tea'], ['unitPrice']],
        ["Is there an offer on the tea, and what's the price?", ['offer', 'Tea'], ['unitPrice']],
        ["What's the size of the tea, and is there a deal on it?", ['size', 'Tea'], ['offer']],
        ['How much is the tea, and what size?', ['unitPrice', 'Tea'], ['size']],
        ["What's the weight of the tea and the rate?", ['size', 'Tea'], ['unitPrice']],
        [
          'Is the tea the cheapest, and is there any scheme on it?',
          ['unitPrice', 'Tea'],
          ['offer'],
        ],
        ['Is there still an offer on the tea, and how big is the box?', ['offer', 'Tea'], ['size']],
        ['What does the tea cost, and is there any promotion?', ['unitPrice', 'Tea'], ['offer']],
        [
          'How much is the new tea, and are there any savings on it?',
          ['unitPrice', 'Tea'],
          ['offer'],
        ],
        ["What's the MRP of the tea, and is there a coupon?", ['unitPrice', 'Tea'], ['offer']],
        ['Is the tea expensive, and is there really a discount?', ['unitPrice', 'Tea'], ['offer']],
        ['How much is one box of tea, and how many grams is it?', ['unitPrice', 'Tea'], ['size']],
        ["Tell me the price of the tea and what's the pack size", ['unitPrice', 'Tea'], ['size']],
        [
          'Is there anything off on the tea, and what is the rate per box?',
          ['offer', 'Tea'],
          ['unitPrice'],
        ],
      ];
      for (const [words, ...both] of tea) {
        const { resolution } = await afterTheRice(words, ...both);
        expect(meant(resolution), words).toEqual([['TEA'], ['TEA']]);
      }
    });

    it('[F02] nor are the verbs of a question, and "they" points back as "it" does', async () => {
      const tea: readonly (readonly [words: string, first: Asked, second: Asked])[] = [
        ["How much was the tea, and what's the size?", ['unitPrice', 'Tea'], ['size']],
        ['How much did the tea cost, and is there a deal on it?', ['unitPrice', 'Tea'], ['offer']],
        ['How much would the tea be, and is there a deal on it?', ['unitPrice', 'Tea'], ['offer']],
        [
          'What deals have you got on the tea, and how much is it?',
          ['offer', 'Tea'],
          ['unitPrice'],
        ],
        ['How many teas have I got, and are they on offer?', ['size', 'Tea'], ['offer']],
        ['How much are the teas, and are they on offer?', ['unitPrice', 'Tea'], ['offer']],
        ["Are the teas on offer, and what's their price?", ['offer', 'Tea'], ['unitPrice']],
      ];
      for (const [words, ...both] of tea) {
        const { resolution } = await afterTheRice(words, ...both);
        expect(meant(resolution), words).toEqual([['TEA'], ['TEA']]);
      }
      for (const words of [
        'How much will I pay, and is there a deal on it?',
        'What is due now, and is there a deal on it?',
        'How much have I spent, and is there a deal on it?',
        'How much did it all come to, and are they on offer?',
      ]) {
        const { resolution } = await afterTheRice(words, ['total'], ['offer']);
        expect(meant(resolution), words).toEqual([[], ['RIC']]);
      }
    });

    it('[F02] a name that nobody knows is found when it begins like a verb', async () => {
      for (const words of [
        'How much is the washing powder, and is there a deal on it?',
        'How much is washing powder, and is there a deal on it?',
        "What's the price of cooking oil, and is there an offer on it?",
        'How much are the red lentils, and are they on offer?',
        'How much was the baking soda, and is there an offer on that one?',
      ]) {
        const { resolution, h } = await afterTheRice(words, ['unitPrice'], ['offer']);
        expect(meant(resolution), words).toEqual([[], []]);
        expect(heard(h, resolution), words).toEqual([CANNOT_FIND, CANNOT_FIND]);
      }
      for (const words of [
        "What's the remaining amount, and is there a deal on it?",
        'How much is being charged now, and is there a deal on it?',
        'How much is owed so far, and is there a deal on it?',
        "What's the running total, and is there a deal on it?",
      ]) {
        const { resolution } = await afterTheRice(words, ['total'], ['offer']);
        expect(meant(resolution), words).toEqual([[], ['RIC']]);
      }
    });

    it('[F02] nor are they where nothing is named: "it" is the item from before', async () => {
      for (const words of [
        'Is there a discount, and how much is it?',
        'Is there a deal, and what does it cost?',
        "What's the status, and is there still an offer on it?",
      ]) {
        const { resolution } = await afterTheRice(words, ['total'], ['unitPrice']);
        expect(meant(resolution), words).toEqual([[], ['RIC']]);
      }
    });

    it('[F02] "it" is left open when it is the cheapest or the dearest item, and not the one from before', async () => {
      for (const words of [
        'What is the cheapest item, and is there a deal on it?',
        "What's the most expensive thing, and is there an offer on it?",
      ]) {
        const { resolution } = await afterTheRice(words, ['total'], ['offer']);
        expect(meant(resolution), words).toEqual([[], 'open']);
      }
    });

    it('[F02] a name that nobody knows is found behind the words that describe it', async () => {
      for (const words of [
        "What's the size of the saffron, and is there a deal on it?",
        'Is there saffron here, and how much is it?',
        'How much is the new saffron, and is there still an offer on it?',
        'What is the price of the best saffron, and is there an offer on it?',
      ]) {
        const { resolution } = await afterTheRice(words, ['size'], ['offer']);
        expect(meant(resolution), words).toEqual([[], []]);
      }
    });

    it('[F02] with two things named, "it" is left open', async () => {
      const both = await afterTheRice(
        'How much are the tea and the bread, and is there a deal on it?',
        ['unitPrice', 'Tea'],
        ['unitPrice', 'Bread'],
        ['offer'],
      );
      expect(meant(both.resolution).at(-1)).toBe('open');
      const unknown = await afterTheRice(
        'How much is the tea, and how much is the saffron, and is there a deal on it?',
        ['unitPrice', 'Tea'],
        ['offer'],
      );
      expect(meant(unknown.resolution).at(-1)).toBe('open');
      expect(heard(unknown.h, unknown.resolution).at(-1)).toBe(WHICH);
    });

    it('[F02] a sentence that names nothing is still about the item from before, in ordinary words', async () => {
      for (const words of [
        "What's my total and is there a deal on it?",
        "What's the total so far, and is there any offer on it?",
        'What do I owe right now, and does it have a discount?',
        'Tell me the total please, and is there an offer on that one?',
        "What's the damage, and is there a deal on it?",
        'How much is my whole bill, and is there a deal on it?',
        "What's the final amount, and is there an offer on it?",
        "What's the grand total, and what about a deal on it?",
        'How much is the shopping today, and is there a deal on it?',
        "What's the full price of everything, and is there a deal on it?",
        "What's the bill at the moment, and is there a deal on it?",
      ]) {
        const { resolution } = await afterTheRice(words, ['total'], ['offer']);
        expect(meant(resolution), words).toEqual([[], ['RIC']]);
      }
    });
  });

  it('[F02] a question of the bill is never left open, and one alone gets a question back instead', async () => {
    const h = harness();
    expect(meant(await asks(h, 'How is it, and what is the total?', ['total'], ['total']))).toEqual(
      [[], []],
    );
    expect((await asks(h, 'Is there a deal on it?', ['offer'])).kind).toBe('clarify');
  });
});
