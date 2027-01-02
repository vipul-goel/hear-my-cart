import { REQUEST_TOPICS, type RequestTopic } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketFacts, BasketView, OpenQuestion } from '../../../services/facade.js';
import { statedByOpen, statedByStatus } from '../../session/facts/index.js';
import { openAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import {
  SKU,
  UNAVAILABLE,
  item,
  keyOf,
  line,
  nineLineView,
  request,
  sampleLines,
  sampleView,
  view,
} from '../../templates/query/test-support.js';
import type { Beside, LeftRequest } from '../types.js';
import {
  ALL_RIGHT,
  BILL_HAS_CHANGED,
  MORE_ON_THE_LIST,
  SHALL_I_GO_ON,
  THREE_AT_A_TIME,
  WITHOUT_THE_CONDITION,
  besideWords,
  billVersion,
  leftRequests,
  nextPart,
  openAnswers,
} from './open-answers.js';

/*
 * The words the call puts around the answers to open questions (docs/FEATURES.md, F02 and F05): how
 * several answers become one line, what is said of a list that has more to give, and how the
 * requests that are still to be asked are named. The answers themselves are the templates', and what
 * a call does with these lines is in open-questions.test.ts and beside-a-request.test.ts.
 */

const asking = (
  ask: OpenQuestion['ask'],
  of: OpenQuestion['of'] = 'all',
  skus: readonly string[] = [],
): OpenQuestion => ({ ask, of, items: skus.map(keyOf), number: 0 });

const THE_BILL = asking('line');
const TOTAL = asking('total');
const HOW_MANY = asking('itemCount');
const DISCOUNTS = asking('discount');
const STATUS = asking('status');

const NINE = nineLineView();
const textOf = (bill: BasketView, question: OpenQuestion, from = 0): string =>
  openAnswer(bill, question, null, from).text;

const several = (...questions: OpenQuestion[]) => ({ questions, more: false });

describe('[F02] the answers to the questions of one sentence are one line', () => {
  it('[F02] in the order asked, joined by a space', () => {
    const bill = sampleView();
    const { words, place } = openAnswers(bill, null, several(DISCOUNTS, TOTAL, HOW_MANY), true);
    expect(words).toBe([DISCOUNTS, TOTAL, HOW_MANY].map((each) => textOf(bill, each)).join(' '));
    expect(place, 'nothing goes on').toBeNull();
  });

  it('[F02] with more than three questions the line ends by saying so', () => {
    const bill = sampleView();
    const { words } = openAnswers(bill, null, { questions: [TOTAL, HOW_MANY], more: true }, true);
    expect(words).toBe(
      `${textOf(bill, TOTAL)} ${textOf(bill, HOW_MANY)} I can answer three questions at a time. Please ask the rest again.`,
    );
  });

  it('[F02] what two answers would both say is said once: what closes two totals that would be, and the same words', () => {
    const bill = sampleView();
    const without = (sku: string): OpenQuestion => asking('totalIfRemoved', 'named', [sku]);
    const { words, states } = openAnswers(
      bill,
      null,
      several(without(SKU.bread), without(SKU.tea)),
      true,
    );
    expect(words).toBe(
      `Without bread, your total would be one thousand forty rupees. Without tea, your total would be nine hundred eighty rupees. Each of these is worked out on its own. The bill has not changed. ${textOf(bill, TOTAL)}`,
    );
    expect(states).toEqual([{ field: 'total' }]);
    const unclear: OpenQuestion = { ...asking('quantity', 'named'), unclear: true };
    const twice = openAnswers(bill, null, several(unclear, { ...unclear, ask: 'size' }), true);
    expect(twice.words).toBe("I'm not sure which item you mean. Please ask about it by name.");
  });

  it('[F02] what the cashier can be asked for goes with whether the caller may ask, in every line with answers', () => {
    const offered = 'You can ask the cashier for it.';
    const bill = sampleView();
    const all = (mayAsk: boolean): readonly string[] => [
      openAnswers(bill, null, several(DISCOUNTS), true, mayAsk).words,
      besideWords(bill, null, { ...several(DISCOUNTS), left: [] }, mayAsk).words,
      nextPart(bill, null, { question: DISCOUNTS, from: 0, bill: billVersion(bill) }, true, mayAsk)
        .words,
    ];
    for (const words of all(true)) expect(words).toContain(offered);
    for (const words of all(false)) expect(words).not.toContain('ask the cashier');
  });

  it('[F08] it states every fact of its answers once, and of a status what the status states', () => {
    const verified = request('VERIFIED');
    const bill = sampleView();
    const { words, states } = openAnswers(bill, verified, several(THE_BILL, TOTAL, STATUS), true);
    expect(words.endsWith(requestStatusAnswer(verified, bill))).toBe(true);
    const all = [
      ...statedByOpen(bill, THE_BILL),
      ...statedByOpen(bill, TOTAL),
      ...statedByStatus(verified, bill),
    ];
    const keys = all.map(({ field, lineId }) => `${field} ${lineId ?? ''}`);
    expect(new Set(keys).size, 'a fact that two answers give').toBeLessThan(keys.length);
    expect(states.map(({ field, lineId }) => `${field} ${lineId ?? ''}`)).toEqual([
      ...new Set(keys),
    ]);
  });

  it('[F02] from a view that gives no facts, each answer says so, and the line states nothing and asks nothing', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      const { words, states, place } = openAnswers(unavailable, null, several(THE_BILL), true);
      expect(words).toBe(textOf(unavailable, THE_BILL));
      expect(states).toEqual([]);
      expect(place).toBeNull();
    }
  });
});

describe('[F02] a list that has more to give', () => {
  it('[F02] ends with the question whether to go on, and says where it goes on', () => {
    const { words, states, place } = openAnswers(NINE, null, several(THE_BILL), true);
    expect(words).toBe(`${textOf(NINE, THE_BILL)} Shall I go on?`);
    expect(place).toEqual({ question: THE_BILL, from: 6, bill: billVersion(NINE) });
    expect(states, 'only of the lines that were said').toEqual(statedByOpen(NINE, THE_BILL));
  });

  it('[T06][F02] where the call may not ask, it says that there is more, and asks nothing', () => {
    const { words, place } = openAnswers(NINE, null, several(THE_BILL), false);
    expect(words).toBe(
      `${textOf(NINE, THE_BILL)} There is more on the list. You can ask for it again afterwards.`,
    );
    expect(words).not.toContain('?');
    expect(place).toBeNull();
  });

  it('[F02] of two such lists only the last goes on, and the question is the last thing said', () => {
    const sizes = asking('size');
    const { words, place } = openAnswers(
      NINE,
      null,
      { questions: [THE_BILL, sizes, TOTAL], more: true },
      true,
    );
    expect(words).toBe(
      [
        textOf(NINE, THE_BILL),
        MORE_ON_THE_LIST,
        textOf(NINE, sizes),
        textOf(NINE, TOTAL),
        THREE_AT_A_TIME,
        SHALL_I_GO_ON,
      ].join(' '),
    );
    expect(place?.question).toBe(sizes);
  });

  it('[F02] a list that is said whole asks nothing', () => {
    const { words, place } = openAnswers(sampleView(), null, several(THE_BILL), true);
    expect(words).toBe(textOf(sampleView(), THE_BILL));
    expect(place).toBeNull();
  });
});

describe('[F02] the next part of a list', () => {
  const first = openAnswers(NINE, null, several(THE_BILL), true).place;
  if (first === null) throw new Error('expected a list with more to give');

  it('[F02] goes on where the part before ended, states what it says, and asks no more at the end', () => {
    const { words, states, place } = nextPart(NINE, null, first, true);
    expect(words).toBe(textOf(NINE, THE_BILL, 6));
    expect(words).not.toContain(SHALL_I_GO_ON);
    expect(states).toEqual(statedByOpen(NINE, THE_BILL, 6));
    expect(place).toBeNull();
  });

  it('[T03] once the bill has changed, says so and gives the list from its start', () => {
    const [coffee, ...others] = NINE.lines;
    if (coffee === undefined) throw new Error('expected a line');
    const changed: readonly BasketFacts[] = [
      { ...NINE, lines: [{ ...coffee, version: coffee.version + 1, quantity: 1 }, ...others] },
      { ...NINE, lines: others, removed: [{ ...coffee, version: 2, quantity: 0 }] },
      { ...NINE, lines: [...NINE.lines, line(SKU.filterCoffee)] },
    ];
    for (const bill of changed) {
      const { words, states, place } = nextPart(bill, null, first, true);
      expect(words).toBe(`${BILL_HAS_CHANGED} ${textOf(bill, THE_BILL)} ${SHALL_I_GO_ON}`);
      expect(states).toEqual(statedByOpen(bill, THE_BILL));
      expect(place).toEqual({ question: THE_BILL, from: 6, bill: billVersion(bill) });
    }
  });

  it('[F02] a checkout marked ready changes nothing on the bill, so the list goes on', () => {
    const ready: BasketFacts = { ...NINE, state: 'READY', revision: NINE.revision + 1 };
    expect(nextPart(ready, null, first, true).words).toBe(textOf(NINE, THE_BILL, 6));
  });

  it('[T13] a bill that cannot be checked now gives that, and no claim that it changed', () => {
    const { words, states, place } = nextPart(UNAVAILABLE.stale, null, first, true);
    expect(words).toBe(textOf(UNAVAILABLE.stale, THE_BILL));
    expect(words).not.toContain(BILL_HAS_CHANGED);
    expect(states).toEqual([]);
    expect(place).toBeNull();
  });

  it('[T06][F02] where the call may not ask, a part with more after it says so and keeps no place', () => {
    const { words, place } = nextPart(NINE, null, { ...first, from: 0 }, false);
    expect(words).toBe(`${textOf(NINE, THE_BILL)} ${MORE_ON_THE_LIST}`);
    expect(place).toBeNull();
  });
});

describe('[F05] the requests of a sentence that are still to be asked', () => {
  const left = (what: LeftRequest['what'], sku: string | null = null): LeftRequest => ({
    what,
    item: sku === null ? null : item(sku),
  });
  const BILL = sampleView();
  const LEAD = 'I take one request at a time. Please ask again afterwards about';

  it.each([
    [left('quantity', SKU.coffee), 'the quantity of instant coffee'],
    [left('remove', SKU.tea), 'removing tea'],
    [left('price', SKU.rice), 'the price of rice'],
    [left('discount', SKU.rice), 'the discount on rice'],
    [left('quantity'), 'another quantity'],
    [left('remove'), 'removing an item'],
    [left('price'), 'a price'],
    [left('discount'), 'a discount'],
    [left(null), 'the other request'],
    [left(null, SKU.tea), 'the other request'],
    // Not on the bill, and sold by the store: its name is one the view gives.
    [left('remove', SKU.filterCoffee), 'removing filter coffee'],
    // An item of the store to be added, and a topic for the cashier, with an item or alone.
    [left('add', SKU.filterCoffee), 'adding filter coffee'],
    [left('add'), 'adding an item'],
    [left('cashier'), 'your request for the cashier'],
    [left('cashier', SKU.tea), 'the cashier and the tea'],
  ])('[F05] %j is said as "%s"', (request, words) => {
    expect(leftRequests(BILL, [request])).toBe(`${LEAD} ${words}.`);
  });

  it('[F05] several of them, each once, in the order said', () => {
    expect(leftRequests(BILL, [left('remove', SKU.tea), left('price', SKU.rice)])).toBe(
      `${LEAD} removing tea and the price of rice.`,
    );
    expect(
      leftRequests(BILL, [
        left('remove', SKU.tea),
        left(null),
        left('price', SKU.rice),
        left('remove', SKU.tea),
        left(null),
      ]),
    ).toBe(`${LEAD} removing tea, the other request and the price of rice.`);
    expect(leftRequests(BILL, [])).toBe('');
  });

  describe('requests for the cashier that were left', () => {
    const topic = (of: RequestTopic, sku: string | null = null): LeftRequest => ({
      ...left('cashier', sku),
      topic: of,
    });

    it.each(REQUEST_TOPICS)(
      '[F05] one alone keeps the words of a request for the cashier: %s',
      (of) => {
        expect(leftRequests(BILL, [topic(of)])).toBe(`${LEAD} your request for the cashier.`);
        expect(leftRequests(BILL, [left('remove', SKU.tea), topic(of)])).toBe(
          `${LEAD} removing tea and your request for the cashier.`,
        );
      },
    );

    it.each<readonly [RequestTopic, string]>([
      ['bag', 'a bag'],
      ['receipt', 'the receipt'],
      ['packingHelp', 'help with packing'],
      ['payment', 'paying'],
      ['wait', 'waiting a moment'],
      ['talk', 'talking with the cashier'],
      ['itemReplacement', 'replacing an item'],
      ['itemQuestion', 'a question about an item'],
      ['itemNotInStore', "an item that is not in the store's list"],
    ])('[F05] two or more are each named by their topic: %s is "%s"', (of, words) => {
      const other = of === 'bag' ? topic('receipt') : topic('bag');
      const otherWords = of === 'bag' ? 'the receipt' : 'a bag';
      expect(leftRequests(BILL, [topic(of), other])).toBe(`${LEAD} ${words} and ${otherWords}.`);
    });

    it('[F05] every topic has words of its own, so that no two are said as one', () => {
      const all = REQUEST_TOPICS.map((of) => topic(of));
      const said = leftRequests(BILL, all);
      expect(said.split(/, | and /u)).toHaveLength(REQUEST_TOPICS.length);
    });

    it('[F05] a topic about an item names it, when the view gives its name', () => {
      expect(leftRequests(BILL, [topic('itemQuestion', SKU.tea), topic('bag')])).toBe(
        `${LEAD} a question about the tea and a bag.`,
      );
      expect(leftRequests(BILL, [topic('bag'), topic('itemReplacement', SKU.bread)])).toBe(
        `${LEAD} a bag and replacing the bread.`,
      );
      for (const unavailable of Object.values(UNAVAILABLE)) {
        expect(leftRequests(unavailable, [topic('itemQuestion', SKU.tea), topic('bag')])).toBe(
          `${LEAD} a question about an item and a bag.`,
        );
      }
    });

    it('[F05] beside other requests, in the order said, and the same topic once', () => {
      expect(
        leftRequests(BILL, [
          topic('bag'),
          left('remove', SKU.tea),
          topic('receipt'),
          topic('bag'),
          topic('packingHelp'),
        ]),
      ).toBe(`${LEAD} a bag, removing tea, the receipt and help with packing.`);
    });

    it('[F05] one whose topic is not known stays a request for the cashier among them', () => {
      expect(leftRequests(BILL, [topic('bag'), left('cashier')])).toBe(
        `${LEAD} a bag and your request for the cashier.`,
      );
      expect(leftRequests(BILL, [left('cashier'), left('cashier')])).toBe(
        `${LEAD} your request for the cashier.`,
      );
    });
  });

  it('[T03][F05] an item that the view does not give now is not named: no facts, or no such item', () => {
    const tea = left('remove', SKU.tea);
    for (const unavailable of Object.values(UNAVAILABLE)) {
      expect(leftRequests(unavailable, [tea])).toBe(`${LEAD} removing an item.`);
    }
    const lines = sampleLines().filter((each) => each.item.sku !== SKU.tea);
    const without = (bill: BasketFacts): BasketFacts => ({
      ...bill,
      catalog: bill.catalog.filter(({ sku }) => sku !== SKU.tea),
    });
    expect(leftRequests(without(view({ lines })), [tea])).toBe(`${LEAD} removing an item.`);
    expect(leftRequests(without(sampleView()), [tea]), 'on the bill').toBe(`${LEAD} removing tea.`);
    const gone = view({ lines, removed: [line(SKU.tea, { quantity: 0 })] });
    expect(leftRequests(without(gone), [tea]), 'taken off it').toBe(`${LEAD} removing tea.`);
  });
});

describe('[T06] what a sentence held beside its request', () => {
  const beside = (parts: Partial<Beside>): Beside => ({
    questions: [],
    more: false,
    left: [],
    ...parts,
  });
  const LEFT: readonly LeftRequest[] = [{ what: 'remove', item: item(SKU.tea) }];

  it('[F05] the answers first, then the requests that were left, as one line', () => {
    const bill = sampleView();
    const { words, states } = besideWords(
      bill,
      null,
      beside({ questions: [TOTAL], more: true, left: LEFT }),
    );
    expect(words).toBe(`${textOf(bill, TOTAL)} ${THREE_AT_A_TIME} ${leftRequests(bill, LEFT)}`);
    expect(states).toEqual(statedByOpen(bill, TOTAL));
    expect(besideWords(bill, null, beside({ left: LEFT })).words).toBe(leftRequests(bill, LEFT));
    expect(besideWords(bill, null, beside({})), 'nothing beside it').toEqual({
      words: '',
      states: [],
    });
  });

  it('[F05] that a condition is not passed on is the last sentence, after the answers and what was left', () => {
    const bill = sampleView();
    const held = beside({ questions: [TOTAL], more: true, left: LEFT });
    const { words, states } = besideWords(bill, null, held, true, true);
    expect(words).toBe(
      `${besideWords(bill, null, held).words} I can't pass on a condition, so this is the request without it.`,
    );
    expect(states).toEqual(besideWords(bill, null, held).states);
  });

  it('[T06] it never asks whether to go on with a list, whatever the list has more to give', () => {
    const { words } = besideWords(NINE, null, beside({ questions: [THE_BILL], left: LEFT }));
    expect(words).toBe(`${textOf(NINE, THE_BILL)} ${MORE_ON_THE_LIST} ${leftRequests(NINE, LEFT)}`);
    expect(words).not.toContain('?');
  });
});

it('[T12] none of these sentences names a key, and only one asks anything', () => {
  const sentences = [
    THREE_AT_A_TIME,
    MORE_ON_THE_LIST,
    BILL_HAS_CHANGED,
    ALL_RIGHT,
    WITHOUT_THE_CONDITION,
    leftRequests(sampleView(), [{ what: null, item: null }]),
  ];
  for (const words of [...sentences, SHALL_I_GO_ON]) {
    expect(words).not.toMatch(/\bpress\b|\bkey\b|\bstar\b|\d/iu);
  }
  for (const words of sentences) expect(words).not.toContain('?');
});
