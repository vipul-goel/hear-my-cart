import type { Sku } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { DraftFacts } from '../../../services/facade.js';
import { SEND_KEYS, WITHDRAW_KEYS, draftReadback, withdrawOffer } from './index.js';

/*
 * The readback templates, filled from drafts the fake facades make over the demo catalog.
 */

const GIVEN_LINE = 'Ask the cashier to change two packets to one?';

function facades(): FakeFacades {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000) });
}

function draftOf(f: FakeFacades, sku: Sku, proposal: Proposal): DraftFacts {
  const line = f.register.line(sku);
  if (line === null) throw new Error(`expected ${sku} on the bill`);
  const made = f.draft.create(line.lineId, proposal);
  if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
  return made.value;
}

/** The text's last sentence. */
function lastSentence(text: string): string {
  return text.split(/(?<=[.?])\s+/u).at(-1) ?? '';
}

describe('[F05] the readback of a draft', () => {
  it('[F05] a coffee draft from two to one uses the given line, with the item and variant around it (EC-CONS-21)', () => {
    const readback = draftReadback(
      draftOf(facades(), 'COF-I', { kind: 'setQuantity', quantity: 1 }),
    );
    expect(readback).toBe(`Instant coffee, 200 g packet. ${GIVEN_LINE} ${SEND_KEYS}`);
  });

  it('[F05] every readback ends with the instruction to press 1 after this message', () => {
    const f = facades();
    const proposals: [Sku, Proposal][] = [
      ['COF-I', { kind: 'setQuantity', quantity: 5 }],
      ['RIC', { kind: 'remove' }],
      ['BRD', { kind: 'setQuantity', quantity: 0 }],
      ['TEA', { kind: 'priceReview' }],
      ['RIC', { kind: 'discountReview' }],
    ];
    for (const [sku, proposal] of proposals) {
      const readback = draftReadback(draftOf(f, sku, proposal));
      expect(lastSentence(readback)).toBe(SEND_KEYS);
      expect(lastSentence(readback)).toMatch(/^After this message, press 1 to send it/u);
    }
  });

  it('[F05] a quantity change states the current and the proposed absolute quantity in words', () => {
    const f = facades();
    expect(draftReadback(draftOf(f, 'RIC', { kind: 'setQuantity', quantity: 3 }))).toBe(
      `Rice, 5 kg bag. Ask the cashier to change one bag to three? ${SEND_KEYS}`,
    );
    expect(draftReadback(draftOf(f, 'BRD', { kind: 'setQuantity', quantity: 42 }))).toBe(
      `Bread, 400 g loaf. Ask the cashier to change one loaf to forty two? ${SEND_KEYS}`,
    );
  });

  it('[F05] a removal says the item is to be removed and what the bill shows; zero reads as a removal', () => {
    const f = facades();
    const removal = `Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? ${SEND_KEYS}`;
    expect(draftReadback(draftOf(f, 'COF-I', { kind: 'remove' }))).toBe(removal);
    expect(draftReadback(draftOf(f, 'COF-I', { kind: 'setQuantity', quantity: 0 }))).toBe(removal);
    expect(draftReadback(draftOf(f, 'TEA', { kind: 'remove' }))).toBe(
      `Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? ${SEND_KEYS}`,
    );
  });

  it('[F05] a review names the item and the exact review type (EC-CONS-22)', () => {
    const f = facades();
    expect(draftReadback(draftOf(f, 'TEA', { kind: 'priceReview' }))).toBe(
      `Tea, 250 g box. Ask the cashier for a price review of this item? ${SEND_KEYS}`,
    );
    expect(draftReadback(draftOf(f, 'RIC', { kind: 'discountReview' }))).toBe(
      `Rice, 5 kg bag. Ask the cashier for a discount review of this item? ${SEND_KEYS}`,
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
      `Filter coffee, 200 g packet. ${GIVEN_LINE} ${SEND_KEYS}`,
    );
  });

  it('[F05] is rendered from the draft facts alone: a later change on the bill does not alter it', () => {
    const f = facades();
    const facts = draftOf(f, 'COF-I', { kind: 'setQuantity', quantity: 1 });
    f.register.setQuantity('COF-I', 5);
    expect(f.register.line('COF-I')?.quantity).toBe(5);
    expect(draftReadback(facts)).toBe(`Instant coffee, 200 g packet. ${GIVEN_LINE} ${SEND_KEYS}`);
  });

  it('[F05] a fact that cannot be said exactly gives no readback at all', () => {
    const facts = draftOf(facades(), 'COF-I', { kind: 'setQuantity', quantity: 1 });
    const broken: DraftFacts[] = [
      { ...facts, draft: { ...facts.draft, proposedQuantity: 120 } },
      { ...facts, draft: { ...facts.draft, proposedQuantity: null } },
      { ...facts, draft: { ...facts.draft, proposedQuantity: 2 } },
      { ...facts, draft: { ...facts.draft, lineVersion: facts.draft.lineVersion + 1 } },
      { ...facts, line: { ...facts.line, quantity: 140 } },
      { ...facts, line: { ...facts.line, item: { ...facts.line.item, spokenName: ' ' } } },
    ];
    for (const facts of broken) expect(draftReadback(facts)).toBe('');
  });
});

describe('[F05] the offer to withdraw a request', () => {
  it('[F05] names the item and ends with 1 to withdraw after this message and 2 to keep it (EC-CONS-19, EC-CONS-20)', () => {
    const coffee = facades().register.line('COF-I');
    const offer = withdrawOffer(coffee?.item ?? null);
    expect(offer).toBe(`Do you want to withdraw your request for instant coffee? ${WITHDRAW_KEYS}`);
    expect(lastSentence(offer)).toMatch(
      /^After this message, press 1 to withdraw it, 2 to keep it/u,
    );
  });

  it('[F05] without an item it speaks of your request', () => {
    expect(withdrawOffer(null)).toBe(`Do you want to withdraw your request? ${WITHDRAW_KEYS}`);
  });
});
