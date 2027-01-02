import {
  OPEN_ASKS,
  QUESTION_SCOPES,
  type ClarifyIntent,
  type Intent,
  type IntentRef,
  type IntentRequest,
  type OpenQuestion,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import basket from '../../../../../fixtures/basket.json' with { type: 'json' };
import { buildIntentContext } from '../context/index.js';
import { defaultFakeIntent } from './index.js';

/*
 * What the built-in rules make of everyday wordings, over two catalogues: that of the demo, and one
 * with none of its names. A wording says A, B, C and D for four items on the bill and S for one that
 * the store sells and the bill does not have.
 */

interface Catalogue {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly spoken: Readonly<Record<string, string>>;
}

const labelOf = (sku: string): string => {
  const item = basket.catalog.find((one) => one.sku === sku);
  if (item === undefined) throw new Error('expected a catalogue item');
  return `${item.name} ${item.size}`;
};
const CATALOGUES: readonly Catalogue[] = [
  {
    name: 'the demo',
    labels: {
      A: labelOf('BRD'),
      B: labelOf('RIC'),
      C: labelOf('TEA'),
      D: labelOf('COF-I'),
      S: labelOf('COF-F'),
    },
    spoken: { A: 'bread', B: 'rice', C: 'tea', D: 'instant coffee', S: 'filter coffee' },
  },
  {
    name: 'another store',
    labels: {
      A: 'Oat milk 1 l',
      B: 'Brown sugar 500 g',
      C: 'Tomato soup 400 ml',
      D: 'Sunflower oil 2 l',
      S: 'Dish soap 750 ml',
    },
    spoken: { A: 'oat milk', B: 'sugar', C: 'tomato soup', D: 'oil', S: 'dish soap' },
  },
];
const ON_BILL = ['A', 'B', 'C', 'D'];

/** An answer in a few words: "linePrice B", "remove A", "line all". */
function told(intent: Intent): string {
  const letter = (ref: IntentRef | undefined): string => {
    if (ref === undefined) return '';
    return ref.startsWith('s') ? ' S' : ` ${ON_BILL[Number(ref.slice(1)) - 1] ?? ref}`;
  };
  const question = ({ ask, of, refs, number }: OpenQuestion): string =>
    `${ask}${of === 'named' ? refs.map(letter).join('') : ` ${of}`}${number === 0 ? '' : ` ${String(number)}`}`;
  const request = (one: IntentRequest | ClarifyIntent): string => {
    switch (one.kind) {
      case 'quantityDraft':
        return `set${letter(one.ref)} to ${String(one.absoluteQuantity)}`;
      case 'relativeQuantityDraft':
        return `change${letter(one.ref)} by ${String(one.delta)}`;
      case 'removeDraft':
        return `remove${letter(one.ref)}`;
      case 'reviewDraft':
        return `check${letter(one.ref)} ${one.subject}`;
      case 'addDraft':
        return `add${letter(one.ref)} ${String(one.quantity)}`;
      case 'topicDraft':
        return `${one.topic}${letter(one.ref)}`;
      case 'clarify':
        return `lacks ${one.change ?? 'something'}${letter(one.ref)}`;
    }
  };
  switch (intent.kind) {
    case 'query':
      return `${intent.field}${letter(intent.ref)}`;
    case 'questions':
      return intent.questions.map(question).join(', ');
    case 'several':
      return [...intent.questions.map(question), ...intent.requests.map(request)].join(', ');
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'reviewDraft':
    case 'addDraft':
    case 'topicDraft':
      return request(intent);
    case 'clarify':
      return intent.change === undefined ? 'clarify' : request(intent);
    default:
      return intent.kind;
  }
}

/** Puts the names of a catalogue in place of the letters. */
const say = (wording: string, { spoken }: Catalogue): string =>
  wording.replace(/\b[ABCDS]\b/g, (letter) => spoken[letter] ?? letter);

function answer(catalogue: Catalogue, wording: string, earlier: readonly string[] = []): string {
  const listed = (letters: readonly string[]) =>
    letters.map((letter) => ({ key: letter, label: catalogue.labels[letter] ?? '' }));
  return told(
    defaultFakeIntent(
      buildIntentContext({
        utterance: say(wording, catalogue),
        candidates: listed(ON_BILL),
        storeItems: listed(['S']),
        recentTurns: earlier.map((text) => ({
          speaker: 'caller' as const,
          text: say(text, catalogue),
        })),
        pendingClarification: null,
      }).context,
    ),
  );
}

/** What each wording comes to, with the wordings that differ from what was expected. */
function wrong(expected: string, wordings: readonly string[], earlier?: readonly string[]) {
  return CATALOGUES.flatMap((catalogue) =>
    wordings
      .map((wording) => [say(wording, catalogue), answer(catalogue, wording, earlier)] as const)
      .filter(([, given]) => given !== expected),
  );
}

type Row = readonly [expected: string, wordings: readonly string[]];

/** At least three wordings of every ask. */
const ASKS: Readonly<Record<(typeof OPEN_ASKS)[number], readonly Row[]>> = {
  quantity: [
    [
      'quantity A',
      ['How many A do I have?', 'How many A are there?', 'What is the quantity of A?'],
    ],
    ['quantity all', ['How many of each item do I have?', 'What is the quantity of each item?']],
  ],
  size: [
    ['size B', ['What size is the B?', 'How big is the B?', 'How much does the B weigh?']],
    ['size all', ['What are the sizes of the items?', 'Tell me the size of each item.']],
  ],
  unitPrice: [
    [
      'unitPrice C',
      ['How much is each C?', 'What is the price per C?', 'What does a single C cost?'],
    ],
    ['unitPrice S', ['How much is the S?', 'What does S cost?', 'What is the price of the S?']],
  ],
  linePrice: [
    ['linePrice C', ['How much is the C?', 'What does the C cost?', 'Tell me the price of the C.']],
    ['linePrice A B', ['How much are the A and the B?', 'What do the A and the B cost?']],
  ],
  discount: [
    [
      'discount B',
      ['Is there a discount on the B?', 'Is the B discounted?', 'Any offer on the B?'],
    ],
    [
      'discount',
      [
        'Is there any discount on any item?',
        'Are there any discounts?',
        'What discounts do I have?',
      ],
    ],
  ],
  offer: [
    [
      'offer B',
      [
        'How much is the B offer worth?',
        'How much would I save with the B offer?',
        'Has the B offer been applied yet?',
      ],
    ],
    [
      'offer offered',
      [
        'Which offers are not applied yet?',
        'Are there any offers that I am missing?',
        'What offers can I still get?',
      ],
    ],
  ],
  onBill: [
    [
      'onBill A',
      [
        'Is the A on my bill?',
        'Did they scan the A?',
        'Do I have any A?',
        'Is there any A in the bag?',
        'They removed the A.',
        'The cashier took the A off.',
        'Did they take the A off?',
        'The A was taken off.',
      ],
    ],
    ['onBill S', ['Is the S on the bill?', 'Is there any S?', 'Did they scan the S?']],
    ['onBill', ['Is there a pineapple on my bill?', 'Is the marmalade in the bag?']],
  ],
  line: [
    ['line C', ['Tell me about the C.', 'What do you know about the C?', 'Read out the C.']],
    [
      'line all',
      [
        'List the items in the bag.',
        'What is in my bag?',
        'Read out everything on the bill.',
        'Can you read my bill?',
        'What have I got?',
      ],
    ],
  ],
  itemCount: [
    [
      'itemCount all',
      [
        'How many items are in my bag?',
        'How many different items do I have?',
        'What is the number of items?',
      ],
    ],
  ],
  unitCount: [
    [
      'unitCount all',
      [
        'How many units do I have?',
        'How many items are there altogether?',
        'How many things do I have in total?',
      ],
    ],
  ],
  sum: [
    [
      'sum A B',
      [
        'How much are the A and the B together?',
        'What do the A and the B come to?',
        'What is the total for the A and the B?',
      ],
    ],
    [
      'linePrice A',
      ['What does the A come to altogether?', 'How much will I pay in all for the A?'],
    ],
  ],
  dearest: [
    [
      'dearest all',
      [
        'Which item is the most expensive?',
        'What is the dearest thing on my bill?',
        'Which one costs the most?',
      ],
    ],
    ['dearest A B', ['Which is dearer, the A or the B?']],
  ],
  cheapest: [
    [
      'cheapest all',
      [
        'Which item is the cheapest?',
        'What has the lowest price?',
        'Which is the least expensive item?',
      ],
    ],
    ['cheapest A B', ['Which is cheaper, the A or the B?']],
  ],
  mostUnits: [
    [
      'mostUnits all',
      [
        'What do I have the most of?',
        'Which item has the highest quantity?',
        'Of which item do I have the most units?',
      ],
    ],
  ],
  total: [
    ['total', ['What is my total?', 'How much is the bill?', 'How much do I have to pay?']],
    ['total', ['What does everything cost?']],
  ],
  totalBeforeDiscounts: [
    [
      'totalBeforeDiscounts all',
      [
        'What is the total before discounts?',
        'How much is the bill without the discounts?',
        'What was the total before any offers?',
      ],
    ],
  ],
  discountsTotal: [
    [
      'discountsTotal all',
      [
        'How much have I saved?',
        'What are my savings in all?',
        'How much is taken off altogether?',
        'What do the discounts come to?',
      ],
    ],
  ],
  changes: [
    ['changes', ['What changed?', 'Has anything changed on my bill?', 'What was just added?']],
  ],
  status: [
    [
      'status',
      [
        'What is the status of my request?',
        'What about my request?',
        'What happened to my request?',
        'Has the cashier approved it?',
      ],
    ],
  ],
  totalIfQuantity: [
    [
      'totalIfQuantity A 3',
      [
        'What would the total be if I had three A?',
        'What if I had three A?',
        'How much would I pay with 3 A?',
      ],
    ],
  ],
  totalIfChange: [
    [
      'totalIfChange A 1',
      [
        'What would the total be with one more A?',
        'What if I took one more A?',
        'If I added another A, how much would it be?',
      ],
    ],
    [
      'totalIfChange A -1',
      ['What would it cost with one A fewer?', 'What if they took one A off?'],
    ],
  ],
  totalIfRemoved: [
    [
      'totalIfRemoved A',
      [
        'Would it be cheaper without the A?',
        'What would the total be if I left out the A?',
        'What if I put the A back?',
        'How much would I save without the A?',
        'What if they remove the A?',
      ],
    ],
    ['totalIfRemoved A B', ['What would the total be without the A and the B?']],
  ],
  totalIfOffer: [
    [
      'totalIfOffer B',
      [
        'What would the total be with the B offer?',
        'Would it be cheaper with the offer on the B?',
        'How much would I pay if the B offer was applied?',
      ],
    ],
    ['totalIfOffer offered', ['What would the total be with all the offers?']],
  ],
  noData: [
    [
      'noData A',
      [
        'When does the A expire?',
        'Is the A organic?',
        'What is the A made of?',
        'Where does the A come from?',
      ],
    ],
    ['noData all', ['Is anything in my bag vegan?']],
  ],
};

/** At least three wordings of every scope. */
const SCOPES: Readonly<Record<(typeof QUESTION_SCOPES)[number], readonly Row[]>> = {
  named: [
    ['linePrice D', ['How much is the D?']],
    ['size D', ['What size is the D?']],
    ['discount D', ['Is there a discount on the D?']],
  ],
  all: [
    ['line all', ['Tell me everything in the bag.', 'What is on my bill?', 'Go through my bill.']],
  ],
  discounted: [
    [
      'line discounted',
      [
        'List the discounted items.',
        'Which items are discounted?',
        'Read out the items with a discount.',
      ],
    ],
    ['itemCount discounted', ['How many items are discounted?', 'How many items have a discount?']],
    ['dearest discounted', ['Which discounted item is the most expensive?']],
    ['sum discounted', ['What do the discounted items cost together?']],
  ],
  offered: [
    [
      'offer offered',
      [
        'Which offers am I missing?',
        'Is there an offer that I have not used yet?',
        'Are there any unused offers?',
      ],
    ],
  ],
  several: [
    [
      'repeats',
      [
        'What do I have more than one of?',
        'Was anything scanned twice?',
        'Has any item been scanned more than once?',
      ],
    ],
  ],
  removed: [
    [
      'line removed',
      ['What was removed?', 'List the items that were taken off.', 'What did they take off?'],
    ],
    ['itemCount removed', ['How many items were removed?']],
  ],
  store: [
    [
      'line store',
      [
        'What else do you sell?',
        'Which items are not on my bill?',
        'List the items in the store.',
        'What does the shop have?',
      ],
    ],
    ['cheapest store', ['What is the cheapest thing you sell?']],
  ],
};

describe('the built-in rules: questions in everyday wordings', () => {
  it.each(OPEN_ASKS)('[F02] "%s" in at least three wordings, over any catalogue', (ask) => {
    const rows = ASKS[ask];
    expect(rows.flatMap(([, wordings]) => wordings).length).toBeGreaterThanOrEqual(3);
    for (const [expected, wordings] of rows) expect(wrong(expected, wordings)).toEqual([]);
  });

  it.each(QUESTION_SCOPES)('[F02] "%s" items in at least three wordings', (scope) => {
    const rows = SCOPES[scope];
    expect(rows.flatMap(([, wordings]) => wordings).length).toBeGreaterThanOrEqual(3);
    for (const [expected, wordings] of rows) expect(wrong(expected, wordings)).toEqual([]);
  });

  it.each<Row>([
    ['discount', ['is there any discount on any item']],
    ['line all', ['list the items in the bag']],
    ['help', ['what can I ask', 'help', 'What else can I ask?']],
  ])('[F02] what callers said in real calls: %s', (expected, wordings) => {
    expect(wrong(expected, wordings)).toEqual([]);
  });

  it('[F02] "it" is the item asked about before, also one that is not on the bill', () => {
    const afterA = ['How much is the A?'];
    expect(wrong('size A', ['How big is it?'], afterA)).toEqual([]);
    expect(wrong('totalIfRemoved A', ['Would it be cheaper without it?'], afterA)).toEqual([]);
    expect(wrong('onBill A', ['Did they scan it?', 'They removed it.'], afterA)).toEqual([]);
    expect(wrong('size S', ['And how big is it?'], ['How much is the S?'])).toEqual([]);
  });

  it('[F02] a question that needs an item and names none is asked back about', () => {
    expect(wrong('clarify', ['How big is it?', 'How much is it?', 'How many are there?'])).toEqual(
      [],
    );
  });
});

describe('the built-in rules: several tasks in one sentence', () => {
  it.each<Row>([
    [
      'linePrice C, total all',
      ['How much is the C and what is the total?', 'How much is the C, and the total?'],
    ],
    ['total all, linePrice C', ['What is the total and how much is the C?']],
    ['linePrice C, discount C', ['How much is the C and is there a discount on it?']],
    ['discount all, line all', ['Are there any discounts? And list the items in my bag.']],
    ['size B, linePrice B', ['What is the size and the price of the B?']],
    ['onBill A, linePrice C', ['Is the A on my bill, and how much is the C?']],
    [
      'quantity A, linePrice C, total all',
      ['How many A do I have, how much is the C and what is the total?'],
    ],
    [
      'total all, discountsTotal all, itemCount all',
      ['What is my total, how much have I saved, and how many items are there?'],
    ],
    [
      'size A, linePrice A, discount A',
      ['What size is the A, how much is it, and is there a discount on it?'],
    ],
    [
      'linePrice A, linePrice B, linePrice C, total all',
      ['How much is the A, how much is the B, how much is the C, and what is the total?'],
    ],
    [
      'totalIfRemoved A, linePrice C',
      ['Would it be cheaper without the A, and how much is the C?'],
    ],
  ])('[F02] questions stay in the order asked: %s', (expected, wordings) => {
    expect(wrong(expected, wordings)).toEqual([]);
  });

  it.each<Row>([
    [
      'total all, remove A',
      [
        'Remove the A and tell me the total.',
        'What is the total, and can you take the A off?',
        'Take the A off and what is the total?',
      ],
    ],
    ['linePrice C, remove C', ['How much is the C, and remove it.']],
    ['remove A, remove B', ['Remove the A and the B.', 'Remove the A and remove the B.']],
    ['set A to 2, set B to 3', ['Make the A two and the B three.']],
    ['remove A, check B discount', ['Remove the A and check the B discount.']],
    ['remove A, change B by 1', ['Remove the A and add one more B.']],
    ['remove A, lacks count B', ['Remove the A and change the quantity of the B.']],
  ])('[F04] a request beside another task: %s', (expected, wordings) => {
    expect(wrong(expected, wordings)).toEqual([]);
  });

  it.each<Row>([
    ['remove C', ["I'm done with the C, remove it.", 'The C costs too much, take it off.']],
    ['remove A', ["Don't remove the B, remove the A."]],
    ['set A to 1', ["I don't want two A, I want one."]],
    ['total', ["Don't take the A off, what is the total?"]],
  ])(
    '[F04] what is only told, or not wanted, beside a task is none itself: %s',
    (expected, wordings) => {
      expect(wrong(expected, wordings)).toEqual([]);
    },
  );
});

describe('the built-in rules: requests in everyday wordings', () => {
  it.each<Row>([
    [
      'remove A',
      [
        'Get rid of the A.',
        'Can you take the A off?',
        'Take the A out of the bag.',
        "I don't want the A.",
        'Could they remove the A, please?',
        'Ask the cashier to take the A off.',
        'Would you take the A off my bill?',
        'I want the cashier to remove the A.',
        'The A should be removed.',
      ],
    ],
    [
      'change A by -1',
      [
        'Could you knock one A off?',
        'Take one A off.',
        'Remove one of the A.',
        'One fewer A.',
        'Reduce the A by one.',
        'Can you take a A off?',
      ],
    ],
    ['change A by 2', ['Add two more A.', 'Two more A, please.', 'Can I have two more A?']],
    ['change A by 1', ['Another A, please.', 'Add a A.', 'Can we get an extra A?']],
    [
      'set A to 1',
      [
        'I only want one A.',
        'Just one A.',
        'Keep one A.',
        'Can you make the A one?',
        'The A should be one.',
      ],
    ],
    ['set B to 3', ['Put the B at three.', 'Bring the B up to three.', 'I want three B.']],
    [
      'check B price',
      [
        'Ask them to check the price of the B.',
        'Can they check what the B costs?',
        'Can you check if the B price is right?',
        // A price that the caller wants set can only be checked.
        'Make the B fifty rupees.',
        'Can you make the B cheaper?',
        'Lower the price of the B.',
      ],
    ],
    [
      'check B discount',
      [
        'Ask them for the B offer.',
        'Apply the B offer.',
        'Can you apply the offer on the B?',
        'I want the B discount.',
        'Ask them to check whether the B has a discount.',
      ],
    ],
    [
      'lacks count A',
      ['Take some of the A off.', 'Fewer A, please.', 'Change the quantity of the A.'],
    ],
    ['lacks range A', ['Make the A 150.', 'I want 120 A.']],
    ['lacks item', ['Remove it.', 'Can you take that off?', 'Make it two.']],
    ['remove S', ['Remove the S.']],
    [
      'add S 1',
      [
        'Add a S.',
        'Add the S, please.',
        'Could you add some S?',
        'Another S, please.',
        'I would like a S.',
        'Can I get a S?',
        'Ask the cashier to add a S.',
      ],
    ],
    ['add S 3', ['Add three S.', 'I want three S.', 'Three more S, please.']],
    ['lacks range S', ['Add 150 S.']],
    ['itemReplacement A', ['The A is damaged.', 'Can you replace the A?', 'I want a different A.']],
    ['itemQuestion A', ['I have a question about the A.', 'Tell the cashier about the A.']],
    [
      'payment',
      ['I want to pay now.', 'Can I pay in cash?', 'Do you take cards?', 'Where do I pay?'],
    ],
    ['packingHelp', ['Can someone carry the A for me?', 'I need help with packing.']],
  ])('[F04] %s', (expected, wordings) => {
    expect(wrong(expected, wordings)).toEqual([]);
  });

  it('[F04] an addition and a topic stand beside other tasks, in the order said', () => {
    expect(wrong('add S 1, bag', ['Add a S, and I need a bag.'])).toEqual([]);
    expect(wrong('total all, payment', ['What is my total, and can I pay by card?'])).toEqual([]);
    expect(wrong('remove A, itemReplacement C', ['Remove the A. The C is torn.'])).toEqual([]);
    // One call for the same topic is enough.
    expect(wrong('itemReplacement C', ['The C is torn. Can I get a different one?'])).toEqual([]);
  });

  it('[F04] a question, a report, a negation and what would be never make a request', () => {
    const none = [
      ...['Did they take the A off?', 'Has the cashier removed the A?', 'Did they add two A?'],
      ...['Did they remove the A and add the B?', 'Why did they take one A off?'],
      ...['Is there only one A?', 'Was it only one A?', 'How do I remove the A?', 'Remove the A?'],
      ...['They removed the A.', 'They took one A off.', 'The cashier has added two A.'],
      ...['The A was removed.', 'I think they put the A back.', 'Someone changed the A to two.'],
      ...["Don't remove the A.", 'Do not take the A off.', "Please don't change the A to two."],
      ...["I don't want the A removed.", "I don't want one more A.", 'Never take the A off.'],
      ...["Don't take the A off and add the B."],
      ...[
        'Would it be cheaper without the A?',
        'What if I take the A off?',
        'What if I remove one A?',
      ],
      ...['If I make the A two, what would the total be?', 'What would it cost with one more A?'],
      ...['Would it be cheaper if I leave the A out and take the B?'],
    ];
    const requests = /remove|change . by|set|check|lacks/;
    for (const catalogue of CATALOGUES) {
      for (const earlier of [[], ['How much is the C?']]) {
        for (const wording of none) {
          const given = answer(catalogue, wording, earlier).replace(/onBill|line removed/g, '');
          expect(given, say(wording, catalogue)).not.toMatch(requests);
        }
      }
    }
  });

  it('[F04] a negation, when nothing else is asked or wanted, asks whether the item is on the bill, as a report does', () => {
    expect(
      wrong('onBill A', [
        "Don't remove the A.",
        'Do not take the A off.',
        'Never take the A off.',
        "No, please don't take the A off.",
        "Please don't change the A to two.",
        "Don't change the quantity of the A.",
        "Don't make the A fifty rupees.",
        "I don't want the A removed.",
        "I don't want one more A.",
        "Don't take the A off, leave it.",
      ]),
    ).toEqual([]);
    expect(wrong('onBill A', ["Don't take it off."], ['How much is the A?'])).toEqual([]);
    expect(wrong('onBill A B', ["Don't take the A and the B off."])).toEqual([]);
    expect(wrong('onBill A, onBill B', ["Don't take the A off, don't take the B off."])).toEqual(
      [],
    );
  });

  it('[F04] a negation beside a task asks for nothing', () => {
    expect(wrong('remove A', ["Don't remove the B, remove the A."])).toEqual([]);
    expect(wrong('remove A', ["Remove the A, don't touch the B."])).toEqual([]);
    expect(
      wrong('total', [
        "Don't take the A off, what is the total?",
        "What's the total? Don't remove the A.",
      ]),
    ).toEqual([]);
    expect(wrong('remove A', ["I don't want the A."])).toEqual([]);
  });

  it('[F04] a sentence that has nothing to do with the bill is not understood, whatever was said before', () => {
    for (const earlier of [[], ['How much is the A?']]) {
      expect(
        wrong(
          'unsupported',
          [
            'What is the weather like today?',
            'Tell me a joke.',
            'Nice store.',
            'The A is lovely, I need one minute.',
          ],
          earlier,
        ),
      ).toEqual([]);
    }
  });
});
