import { describe, expect, it } from 'vitest';

import { HOW_TO_ANSWER, callOn, readbackOf } from './call-open-support.js';
import {
  LEFT,
  add,
  additionQuestion,
  callCashier,
  draftsOf,
} from './more-requests-open-support.js';
import { BILLS, proposing, type BillName, type Proposed } from './open-support.js';

/*
 * What is named as still to be asked when a sentence holds several requests (docs/TEST_PLAN.md, T04;
 * docs/FEATURES.md, F04): each request that the caller made and no other, also one that the reply of
 * the model leaves out. No document fixes how a topic is named there, so these tests state what must
 * tell it from the others, and that no word of the caller's own is passed on.
 */

const removal = (item: 'bread' | 'tea'): Proposed => ({ do: 'remove', items: [item] });
/** One request for help that is left may be named by its topic or as a request for the cashier. */
const BAG_IS_LEFT = /\b(?:bag|cashier)\b/;
const RECEIPT_IS_LEFT = /\b(?:receipt|cashier)\b/;
const TALK_IS_LEFT = /\b(?:talk|speak|cashier)\b/;

interface Sentence {
  readonly words: string;
  readonly requests: readonly Proposed[];
  /** What the question must be. */
  readonly first: RegExp | string;
  /** What the line before it must name. */
  readonly leaves: readonly RegExp[];
  /** What the caller said and nothing may repeat. */
  readonly hides?: RegExp;
}

/** Says it, and gives the line that names what is left. The first request alone is drafted. */
async function leftOf(sentence: Sentence, bill: BillName = 'sample'): Promise<string> {
  const { words, requests, first, leaves, hides } = sentence;
  const call = await callOn(bill);
  const heard = await call.say(words, proposing(...requests));
  expect(heard, 'what is left, and the question last').toHaveLength(2);
  const [before = '', question = ''] = heard;
  if (typeof first === 'string') expect(question).toBe(first);
  else expect(question).toMatch(first);
  expect(question.endsWith(HOW_TO_ANSWER), question).toBe(true);
  const named = LEFT.exec(before)?.[1] ?? '';
  for (const pattern of leaves) expect(named, before).toMatch(pattern);
  if (hides !== undefined) expect(heard.join(' ')).not.toMatch(hides);
  expect(draftsOf(call)).toBe(1);
  expect(call.done().sent).toBe(0);
  return named;
}

describe('[T04] nothing is named that nobody asked for', () => {
  const WITH_A_BAG: readonly Sentence[] = [
    {
      words: 'remove the bread and add a bag',
      requests: [removal('bread'), callCashier('bag')],
      first: readbackOf(BILLS.sample, removal('bread')),
      leaves: [BAG_IS_LEFT],
    },
    {
      words: 'add a bag and a receipt',
      requests: [callCashier('bag'), callCashier('receipt')],
      first: /^Ask the cashier\b.*\bbag\b/,
      leaves: [RECEIPT_IS_LEFT],
    },
    {
      words: 'please add a bag and call someone',
      requests: [callCashier('bag'), callCashier('talk')],
      first: /^Ask the cashier\b.*\bbag\b/,
      leaves: [TALK_IS_LEFT],
    },
    {
      words: 'i need help with packing and a bag',
      requests: [callCashier('packingHelp'), callCashier('bag')],
      first: /^Ask the cashier\b.*\b(?:pack|carry)/,
      leaves: [BAG_IS_LEFT],
    },
  ];

  it.each(
    WITH_A_BAG.flatMap((sentence) => [
      { ...sentence, sentence, bill: 'sample' as const, rice: 'rice on the bill' },
      { ...sentence, sentence, bill: 'noOffer' as const, rice: 'no rice on the bill' },
    ]),
  )(
    '[T04] "$words" with $rice: a bag is not taken for a bag of rice',
    async ({ sentence, bill }) => {
      const named = await leftOf(sentence, bill);
      expect(named).not.toMatch(/\b(?:rice|quantity|coffee|tea|bread)\b/);
    },
  );
});

describe('[T04] a request that the reply leaves out is named, not dropped', () => {
  it.each<Sentence & { readonly only: string }>([
    {
      words: 'remove the tea and i need a bag',
      only: 'the bag',
      requests: [callCashier('bag')],
      first: /^Ask the cashier\b.*\bbag\b/,
      leaves: [/^removing tea$/],
    },
    {
      words: 'remove the tea and i need a bag',
      only: 'the removal',
      requests: [removal('tea')],
      first: readbackOf(BILLS.sample, removal('tea')),
      leaves: [BAG_IS_LEFT],
    },
    {
      words: 'add a filter coffee and a bag',
      only: 'the coffee',
      requests: [add('filter')],
      first: additionQuestion('filter', 1),
      leaves: [BAG_IS_LEFT],
    },
  ])('[T04] "$words" when the reply holds only $only', async (sentence) => {
    await leftOf(sentence);
  });
});

describe('[T04] two or more requests for help that are left are each named', () => {
  it.each<Sentence>([
    {
      words: 'i need a bag, a receipt and help with packing',
      requests: [callCashier('bag'), callCashier('receipt'), callCashier('packingHelp')],
      first: /^Ask the cashier\b.*\bbag\b/,
      leaves: [/\breceipt\b/, /\b(?:pack|carry)/],
    },
    {
      words: 'i need a bag, a printed receipt and someone to carry this, my hands are weak',
      requests: [callCashier('bag'), callCashier('receipt'), callCashier('packingHelp')],
      first: /^Ask the cashier\b.*\bbag\b/,
      leaves: [/\breceipt\b/, /\b(?:pack|carry)/],
      hides: /\b(?:printed|someone|hands|weak)\b/,
    },
    {
      words: 'can i pay by card, call the manager, and please wait a minute',
      requests: [callCashier('payment'), callCashier('talk'), callCashier('wait')],
      first: /^Ask the cashier\b.*\bpay/,
      leaves: [/\b(?:talk|speak)/, /\bwait/],
      hides: /\b(?:card|manager|minute)\b/,
    },
    {
      words: 'remove the bread, i need a bag and a receipt',
      requests: [removal('bread'), callCashier('bag'), callCashier('receipt')],
      first: readbackOf(BILLS.sample, removal('bread')),
      leaves: [/\bbag\b/, /\breceipt\b/],
    },
  ])('[T04] "$words"', async (sentence) => {
    await leftOf(sentence);
  });
});
