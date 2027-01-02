import { LINE_TOPICS, REQUEST_TOPICS, type RequestTopic, type Sku } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type {
  AddItemDraftFacts,
  LineTopicDraftFacts,
  PlainTopicDraftFacts,
} from '../../../services/facade.js';
import { NO_DATA } from '../query/open.js';
import {
  ANSWER_KEYS,
  ANSWER_KEYS_ALONE,
  ANSWER_TO_SEND,
  draftReadback,
  offeredReadback,
  withdrawOffer,
} from './index.js';

/*
 * The readbacks of the two kinds of draft that change no line: an addition of an item of the store,
 * and a topic for the cashier. They are filled from drafts the fake facades make over the demo
 * catalog, and every sentence is written out here.
 */

const TO_SEND = ' Please say yes to send it, or no to cancel it.';
const FILTER_COFFEE = 'COF-F' as Sku;
const TEA = 'TEA' as Sku;

function facades(): FakeFacades {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000) });
}

function additionOf(f: FakeFacades, sku: Sku, quantity: number): AddItemDraftFacts {
  const made = f.draft.createAddition({ sku, variant: STANDARD_VARIANT }, quantity);
  if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
  return made.value;
}

function topicOf(f: FakeFacades, topic: RequestTopic): PlainTopicDraftFacts {
  const made = f.draft.createTopic({ topic, lineId: null });
  if (!made.ok || 'line' in made.value) throw new Error('expected a draft of a topic alone');
  return made.value;
}

function lineTopicOf(
  f: FakeFacades,
  topic: (typeof LINE_TOPICS)[number],
  sku: Sku,
): LineTopicDraftFacts {
  const line = f.register.line(sku);
  if (line === null) throw new Error(`expected ${sku} on the bill`);
  const made = f.draft.createTopic({ topic, lineId: line.lineId });
  if (!made.ok || !('line' in made.value)) throw new Error('expected a draft about a line');
  return made.value;
}

/** The question of a text, up to its only question mark, and what follows that. */
function parted(text: string): readonly [question: string, ending: string] {
  expect(text.match(/\?/gu), 'one question mark').toHaveLength(1);
  const end = text.indexOf('?') + 1;
  return [text.slice(0, end), text.slice(end)];
}

describe('[F05] the readback of an addition', () => {
  it('[F05] says how many, the item of the store with its size, and the list price of one, in words', () => {
    expect(draftReadback(additionOf(facades(), FILTER_COFFEE, 1))).toBe(
      `Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees?${TO_SEND}`,
    );
  });

  it('[F05] with more than one it says the count in words and the price of each', () => {
    expect(draftReadback(additionOf(facades(), FILTER_COFFEE, 3))).toBe(
      `Ask the cashier to add three packets of filter coffee, two hundred grams, at two hundred sixty rupees each?${TO_SEND}`,
    );
    expect(draftReadback(additionOf(facades(), FILTER_COFFEE, 99))).toContain(
      'to add ninety nine packets of filter coffee',
    );
  });

  it('[F05] while the list cannot be read it states no price, and asks for the same item and count', () => {
    const facts = additionOf(facades(), FILTER_COFFEE, 1);
    expect(draftReadback(facts, ANSWER_TO_SEND, false)).toBe(
      `Ask the cashier to add one packet of filter coffee, two hundred grams?${TO_SEND}`,
    );
    const unpriced = { ...facts, storeItem: { ...facts.storeItem, unitPricePaise: Number.NaN } };
    expect(draftReadback(unpriced as AddItemDraftFacts)).toBe(
      `Ask the cashier to add one packet of filter coffee, two hundred grams?${TO_SEND}`,
    );
  });

  it('[T06][F05] with each ending the question is the same, and exactly that one sentence follows it, with no question mark', () => {
    const facts = additionOf(facades(), FILTER_COFFEE, 2);
    const [question] = parted(draftReadback(facts));
    for (const ending of [ANSWER_TO_SEND, ANSWER_KEYS, ANSWER_KEYS_ALONE] as const) {
      expect(parted(draftReadback(facts, ending))).toEqual([question, ending]);
    }
  });

  it('[F05] a fact that cannot be said exactly gives no readback at all', () => {
    const facts = additionOf(facades(), FILTER_COFFEE, 1);
    const broken = [
      { ...facts, draft: { ...facts.draft, quantity: 0 } },
      { ...facts, draft: { ...facts.draft, quantity: 100 } },
      { ...facts, draft: { ...facts.draft, quantity: 1.5 } },
      { ...facts, draft: { ...facts.draft, sku: TEA } },
      {
        ...facts,
        storeItem: { ...facts.storeItem, item: { ...facts.storeItem.item, spokenName: ' ' } },
      },
    ] as AddItemDraftFacts[];
    for (const facts of broken) {
      for (const ending of [ANSWER_TO_SEND, ANSWER_KEYS, ANSWER_KEYS_ALONE] as const) {
        expect(draftReadback(facts, ending)).toBe('');
      }
    }
  });
});

describe('[F05] the readback of a topic for the cashier', () => {
  const ALONE: Readonly<Record<RequestTopic, string>> = {
    itemQuestion: 'Ask the cashier a question about an item?',
    itemReplacement: 'Ask the cashier to replace an item?',
    itemNotInStore: "Ask the cashier for an item that is not in the store's list?",
    bag: 'Ask the cashier for a bag?',
    packingHelp: 'Ask the cashier for help with packing?',
    payment: 'Ask the cashier about paying?',
    receipt: 'Ask the cashier about the receipt?',
    wait: 'Ask the cashier to wait a moment?',
    talk: 'Ask the cashier to talk with you?',
  };

  it('[F05] each of the nine topics has one question of its own, word for word, and then what to say', () => {
    const f = facades();
    expect(Object.keys(ALONE).sort()).toEqual([...REQUEST_TOPICS].sort());
    for (const topic of REQUEST_TOPICS) {
      expect(draftReadback(topicOf(f, topic)), topic).toBe(`${ALONE[topic]}${TO_SEND}`);
    }
    expect(new Set(Object.values(ALONE)).size).toBe(REQUEST_TOPICS.length);
  });

  it('[F05] the two topics that can be about an item name it from the catalog', () => {
    const f = facades();
    const name = f.register.line(TEA)?.item.spokenName ?? '';
    expect(name).not.toBe('');
    expect(draftReadback(lineTopicOf(f, 'itemQuestion', TEA))).toBe(
      `Ask the cashier about the ${name}?${TO_SEND}`,
    );
    expect(draftReadback(lineTopicOf(f, 'itemReplacement', TEA))).toBe(
      `Ask the cashier to replace the ${name}?${TO_SEND}`,
    );
  });

  it('[T06][F05] with each ending the question is the same, and exactly that one sentence follows it, with no question mark', () => {
    const f = facades();
    const drafts = [
      ...REQUEST_TOPICS.map((topic) => topicOf(f, topic)),
      ...LINE_TOPICS.map((topic) => lineTopicOf(f, topic, TEA)),
    ];
    for (const facts of drafts) {
      const [question] = parted(draftReadback(facts));
      for (const ending of [ANSWER_TO_SEND, ANSWER_KEYS, ANSWER_KEYS_ALONE] as const) {
        expect(parted(draftReadback(facts, ending))).toEqual([question, ending]);
      }
    }
  });

  it('[F05] a topic about a line that is not the draft’s, or an item with no name, gives no readback', () => {
    const facts = lineTopicOf(facades(), 'itemQuestion', TEA);
    const broken = [
      { ...facts, draft: { ...facts.draft, lineVersion: facts.draft.lineVersion + 1 } },
      { ...facts, line: { ...facts.line, item: { ...facts.line.item, spokenName: '' } } },
    ] as LineTopicDraftFacts[];
    for (const facts of broken) expect(draftReadback(facts)).toBe('');
  });
});

describe('[F04] the readback of a topic that the call offers by itself', () => {
  it('[F04] is one message: the short line, the question of the topic, and what to say', () => {
    const f = facades();
    const name = f.register.line(TEA)?.item.spokenName ?? '';
    expect(NO_DATA).toBe("I don't have that information.");
    expect(offeredReadback(lineTopicOf(f, 'itemQuestion', TEA))).toBe(
      `I don't have that information. Ask the cashier about the ${name}?${TO_SEND}`,
    );
    expect(offeredReadback(topicOf(f, 'itemQuestion'))).toBe(
      `I don't have that information. Ask the cashier a question about an item?${TO_SEND}`,
    );
  });

  it('[T06][F04] its only question mark ends the question of the topic, with each ending', () => {
    const facts = topicOf(facades(), 'itemQuestion');
    for (const ending of [ANSWER_TO_SEND, ANSWER_KEYS, ANSWER_KEYS_ALONE] as const) {
      expect(parted(offeredReadback(facts, ending))).toEqual([
        `${NO_DATA} Ask the cashier a question about an item?`,
        ending,
      ]);
    }
  });

  it('[F04] a draft with no readback is offered with no words at all', () => {
    const facts = lineTopicOf(facades(), 'itemQuestion', TEA);
    const broken = {
      ...facts,
      draft: { ...facts.draft, lineVersion: facts.draft.lineVersion + 1 },
    };
    expect(offeredReadback(broken as LineTopicDraftFacts)).toBe('');
  });
});

describe('[F05] the offer to withdraw an addition or a topic', () => {
  const f = facades();
  const coffee = f.query.view();
  const filter = coffee.available
    ? (coffee.catalog.find(({ sku }) => sku === FILTER_COFFEE) ?? null)
    : null;
  const tea = f.register.line(TEA)?.item ?? null;

  it('[F05] an addition names the item that was to be added', () => {
    expect(filter).not.toBeNull();
    expect(withdrawOffer(filter, undefined, 'addition')).toBe(
      'Do you want to withdraw your request to add filter coffee? Please say yes to withdraw it, or no to keep it.',
    );
  });

  it('[F05] a topic names its item where it has one, and none where it has none', () => {
    expect(withdrawOffer(tea, undefined, 'topic')).toBe(
      `Do you want to withdraw your request to the cashier about the ${tea?.spokenName ?? ''}? Please say yes to withdraw it, or no to keep it.`,
    );
    expect(withdrawOffer(null, undefined, 'topic')).toBe(
      'Do you want to withdraw your request to the cashier? Please say yes to withdraw it, or no to keep it.',
    );
  });

  it('[T06][F05] each has one question, and then the ending it was asked with', () => {
    for (const kind of ['addition', 'topic'] as const) {
      for (const item of [filter, null]) {
        const [question] = parted(withdrawOffer(item, undefined, kind));
        for (const ending of [ANSWER_KEYS, ANSWER_KEYS_ALONE] as const) {
          expect(parted(withdrawOffer(item, ending, kind))).toEqual([question, ending]);
        }
      }
    }
    expect(withdrawOffer(null, undefined, 'addition')).toBe(withdrawOffer(null));
  });
});
