import type { Sku } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { LineDraftFacts } from '../../../services/facade.js';
import {
  ANSWER_KEYS,
  ANSWER_KEYS_ALONE,
  ANSWER_TO_SEND,
  ANSWER_TO_WITHDRAW,
  draftReadback,
  withdrawOffer,
} from './index.js';

/*
 * The readback templates, filled from drafts the fake facades make over the demo catalog. A question
 * is always followed by exactly one sentence on how to answer it, written out here.
 */

const GIVEN_LINE =
  'Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
const TO_SEND = ' Please say yes to send it, or no to cancel it.';
const TO_WITHDRAW = ' Please say yes to withdraw it, or no to keep it.';
const WITH_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
const KEYS_ALONE = ' Press 1 for yes, 2 for no.';
/** A key by its name, and the words that go with one. The size of a pack is no key. */
const NAMES_A_KEY = /\bpress|\bkeys?\b|\bafter this message\b|\b\d+\b(?! k?g\b)|[#*]/iu;

function facades(): FakeFacades {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000) });
}

function draftOf(f: FakeFacades, sku: Sku, proposal: Proposal): LineDraftFacts {
  const line = f.register.line(sku);
  if (line === null) throw new Error(`expected ${sku} on the bill`);
  const made = f.draft.create(line.lineId, proposal);
  if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
  return made.value;
}

/** The text's last two sentences: its question, and how to answer it. */
function lastSentences(text: string): readonly string[] {
  return text.split(/(?<=[.?])\s+/u).slice(-2);
}

/** The question of a text, up to its question mark, and what follows that. */
function parted(text: string): readonly [question: string, ending: string] {
  expect(text.match(/\?/gu), 'one question mark').toHaveLength(1);
  const end = text.indexOf('?') + 1;
  return [text.slice(0, end), text.slice(end)];
}

describe('[F05] the readback of a draft', () => {
  it('[F05] a coffee draft from two to one uses the given line, with the item and variant around it (EC-CONS-21)', () => {
    const readback = draftReadback(
      draftOf(facades(), 'COF-I', { kind: 'setQuantity', quantity: 1 }),
    );
    expect(readback).toBe(`Instant coffee, 200 g packet. ${GIVEN_LINE}`);
  });

  const PROPOSALS: readonly (readonly [Sku, Proposal])[] = [
    ['COF-I', { kind: 'setQuantity', quantity: 5 }],
    ['RIC', { kind: 'remove' }],
    ['BRD', { kind: 'setQuantity', quantity: 0 }],
    ['TEA', { kind: 'priceReview' }],
    ['RIC', { kind: 'discountReview' }],
  ];

  it('[T06][F05] every readback ends with its question and then what to say, word for word, and names no key', () => {
    expect(ANSWER_TO_SEND).toBe(TO_SEND);
    const f = facades();
    for (const [sku, proposal] of PROPOSALS) {
      const readback = draftReadback(draftOf(f, sku, proposal));
      expect(lastSentences(readback)).toEqual([
        expect.stringMatching(/^Ask the cashier .*\?$/u),
        'Please say yes to send it, or no to cancel it.',
      ]);
      expect(readback).not.toMatch(NAMES_A_KEY);
    }
  });

  it('[T06][F05] with each ending the question is the same, and exactly that one sentence follows it, with no question mark', () => {
    const f = facades();
    for (const [sku, proposal] of PROPOSALS) {
      const facts = draftOf(f, sku, proposal);
      const [question] = parted(draftReadback(facts));
      for (const [given, ending] of [
        [undefined, TO_SEND],
        [ANSWER_TO_SEND, TO_SEND],
        [ANSWER_KEYS, WITH_KEYS],
        [ANSWER_KEYS_ALONE, KEYS_ALONE],
      ] as const) {
        expect(parted(draftReadback(facts, given))).toEqual([question, ending]);
      }
    }
  });

  it('[F05] read with the keys, it is the same question and then says that yes and no can be said or pressed, word for word', () => {
    expect(ANSWER_KEYS).toBe(WITH_KEYS);
    const f = facades();
    for (const [sku, proposal] of PROPOSALS) {
      const facts = draftOf(f, sku, proposal);
      const [question] = parted(draftReadback(facts));
      expect(draftReadback(facts, ANSWER_KEYS)).toBe(
        `${question} Say yes or no, or press 1 for yes, 2 for no.`,
      );
    }
  });

  it('[F05] read while speech is paused, it is the same question and then names the keys alone, word for word', () => {
    expect(ANSWER_KEYS_ALONE).toBe(KEYS_ALONE);
    const f = facades();
    for (const [sku, proposal] of PROPOSALS) {
      const facts = draftOf(f, sku, proposal);
      const [question] = parted(draftReadback(facts));
      const paused = draftReadback(facts, ANSWER_KEYS_ALONE);
      expect(paused).toBe(`${question} Press 1 for yes, 2 for no.`);
      expect(paused, 'nothing said can be an answer').not.toMatch(/\bsay\b/iu);
    }
  });

  it('[F05] the ending of an offer to withdraw, or none, is no ending of a readback', () => {
    const facts = draftOf(facades(), 'COF-I', { kind: 'remove' });
    const readAs = (ending: Parameters<typeof draftReadback>[1]): string =>
      draftReadback(facts, ending);
    // @ts-expect-error a request is not withdrawn, so its question cannot end so
    readAs(ANSWER_TO_WITHDRAW);
    // @ts-expect-error a question is never read without how to answer it
    readAs('');
    expect(readAs(ANSWER_TO_SEND)).toBe(draftReadback(facts));
  });

  it('[F05] a quantity change states the current and the proposed absolute quantity in words', () => {
    const f = facades();
    expect(draftReadback(draftOf(f, 'RIC', { kind: 'setQuantity', quantity: 3 }))).toBe(
      'Rice, 5 kg bag. Ask the cashier to change one bag to three? Please say yes to send it, or no to cancel it.',
    );
    expect(draftReadback(draftOf(f, 'BRD', { kind: 'setQuantity', quantity: 42 }))).toBe(
      'Bread, 400 g loaf. Ask the cashier to change one loaf to forty two? Please say yes to send it, or no to cancel it.',
    );
  });

  it('[F05] a removal says the item is to be removed and what the bill shows; zero reads as a removal', () => {
    const f = facades();
    const removal =
      'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
    expect(draftReadback(draftOf(f, 'COF-I', { kind: 'remove' }))).toBe(removal);
    expect(draftReadback(draftOf(f, 'COF-I', { kind: 'setQuantity', quantity: 0 }))).toBe(removal);
    expect(draftReadback(draftOf(f, 'TEA', { kind: 'remove' }))).toBe(
      'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    );
  });

  it('[F05] a review names the item and the exact review type (EC-CONS-22)', () => {
    const f = facades();
    expect(draftReadback(draftOf(f, 'TEA', { kind: 'priceReview' }))).toBe(
      'Tea, 250 g box. Ask the cashier for a price review of this item? Please say yes to send it, or no to cancel it.',
    );
    expect(draftReadback(draftOf(f, 'RIC', { kind: 'discountReview' }))).toBe(
      'Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it.',
    );
  });

  it('[F05] the item and variant come from the catalog: instant and filter coffee are told apart', () => {
    const f = createFakeFacades({
      clock: createFakeScheduler(1_000_000),
      lines: [
        { sku: 'COF-I', quantity: 2 },
        { sku: 'COF-F', quantity: 2 },
      ],
    });
    expect(draftReadback(draftOf(f, 'COF-F', { kind: 'setQuantity', quantity: 1 }))).toBe(
      `Filter coffee, 200 g packet. ${GIVEN_LINE}`,
    );
  });

  it('[F05] is rendered from the draft facts alone: a later change on the bill does not alter it', () => {
    const f = facades();
    const facts = draftOf(f, 'COF-I', { kind: 'setQuantity', quantity: 1 });
    f.register.setQuantity('COF-I', 5);
    expect(f.register.line('COF-I')?.quantity).toBe(5);
    expect(draftReadback(facts)).toBe(`Instant coffee, 200 g packet. ${GIVEN_LINE}`);
  });

  it('[F05] a fact that cannot be said exactly gives no readback at all', () => {
    const facts = draftOf(facades(), 'COF-I', { kind: 'setQuantity', quantity: 1 });
    const broken: LineDraftFacts[] = [
      { ...facts, draft: { ...facts.draft, proposedQuantity: 120 } },
      { ...facts, draft: { ...facts.draft, proposedQuantity: null } },
      { ...facts, draft: { ...facts.draft, proposedQuantity: 2 } },
      { ...facts, draft: { ...facts.draft, lineVersion: facts.draft.lineVersion + 1 } },
      { ...facts, line: { ...facts.line, quantity: 140 } },
      { ...facts, line: { ...facts.line, item: { ...facts.line.item, spokenName: ' ' } } },
    ];
    for (const facts of broken) expect(draftReadback(facts)).toBe('');
    for (const facts of broken) {
      for (const ending of [ANSWER_TO_SEND, ANSWER_KEYS, ANSWER_KEYS_ALONE] as const) {
        expect(draftReadback(facts, ending), 'nor an ending without a question').toBe('');
      }
    }
  });
});

describe('[F05] the offer to withdraw a request', () => {
  const coffee = facades().register.line('COF-I')?.item ?? null;

  it('[T06][F05] names the item, ends with its question and then what to say, and names no key (EC-CONS-19, EC-CONS-20)', () => {
    const offer = withdrawOffer(coffee);
    expect(ANSWER_TO_WITHDRAW).toBe(TO_WITHDRAW);
    expect(offer).toBe(
      'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.',
    );
    expect(offer).not.toMatch(NAMES_A_KEY);
  });

  it('[T06][F05] with each ending the question is the same, and exactly that one sentence follows it, with no question mark', () => {
    for (const item of [coffee, null]) {
      const [question] = parted(withdrawOffer(item));
      for (const [given, ending] of [
        [undefined, TO_WITHDRAW],
        [ANSWER_TO_WITHDRAW, TO_WITHDRAW],
        [ANSWER_KEYS, WITH_KEYS],
        [ANSWER_KEYS_ALONE, KEYS_ALONE],
      ] as const) {
        expect(parted(withdrawOffer(item, given))).toEqual([question, ending]);
      }
    }
  });

  it('[F05] the ending of a readback, or none, is no ending of an offer', () => {
    const readAs = (ending: Parameters<typeof withdrawOffer>[1]): string =>
      withdrawOffer(coffee, ending);
    // @ts-expect-error a yes to an offer sends nothing, so its question cannot end so
    readAs(ANSWER_TO_SEND);
    // @ts-expect-error a question is never read without how to answer it
    readAs('');
    expect(readAs(ANSWER_TO_WITHDRAW)).toBe(withdrawOffer(coffee));
  });

  it('[F05] read with the keys, it is the same and then says that yes and no can be said or pressed, word for word', () => {
    expect(withdrawOffer(coffee, ANSWER_KEYS)).toBe(
      'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.',
    );
  });

  it('[F05] read while speech is paused, it is the same and then names the keys alone, word for word', () => {
    expect(withdrawOffer(coffee, ANSWER_KEYS_ALONE)).toBe(
      'Do you want to withdraw your request for instant coffee? Press 1 for yes, 2 for no.',
    );
  });

  it('[F05] without an item it speaks of your request', () => {
    expect(withdrawOffer(null)).toBe(
      'Do you want to withdraw your request? Please say yes to withdraw it, or no to keep it.',
    );
  });
});
