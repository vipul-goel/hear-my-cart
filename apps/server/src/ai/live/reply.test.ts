import {
  INTENT_KINDS,
  IntentSchema,
  LINE_TOPICS,
  OPEN_ASKS,
  QUESTION_SCOPES,
  REQUEST_TOPICS,
  type RequestTopic,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  PLAIN_REPLIES,
  READING_REPLIES,
  REPLY_REQUESTS,
  REPLY_SETTINGS,
  REPLY_TOPICS,
  intentOfReply,
} from './index.js';

/*
 * From the reply form to an intent: the one table, the words with other capitals, and that no value
 * at all makes it throw.
 */

interface Question {
  readonly ask: string;
  readonly of: string;
  readonly items: readonly string[];
  readonly number: number;
}
interface Request {
  readonly do: string;
  readonly topic: string;
  readonly items: readonly string[];
  readonly number: number;
}

const question = (
  ask: string,
  of: string,
  items: readonly string[] = [],
  number = 0,
): Question => ({ ask, of, items, number });
const request = (action: string, items: readonly string[], number = 0): Request => ({
  do: action,
  topic: 'none',
  items,
  number,
});
const call = (topic: string, items: readonly string[] = [], number = 0): Request => ({
  do: 'callCashier',
  topic,
  items,
  number,
});
/** The requests that are about one item: all but a call for the cashier. */
const OF_AN_ITEM = REPLY_REQUESTS.filter((action) => action !== 'callCashier');
const asks = (questions: readonly unknown[], requests: readonly unknown[] = []): unknown => ({
  intent: { kind: 'asks', questions, requests },
});
/** The question as the intent has it. */
const open = ({ items, ...rest }: Question): unknown => ({ ...rest, refs: items });
const questions = (...list: Question[]): unknown => ({
  kind: 'questions',
  questions: list.map(open),
});

describe('one question', () => {
  it.each([
    [question('quantity', 'named', ['r1']), { kind: 'query', field: 'quantity', ref: 'r1' }],
    [question('size', 'named', ['r1']), { kind: 'query', field: 'size', ref: 'r1' }],
    [question('unitPrice', 'named', ['r1']), { kind: 'query', field: 'unitPrice', ref: 'r1' }],
    [question('linePrice', 'named', ['r1']), { kind: 'query', field: 'linePrice', ref: 'r1' }],
    [question('discount', 'named', ['r1']), { kind: 'query', field: 'discount', ref: 'r1' }],
    [question('discount', 'all'), { kind: 'query', field: 'discount' }],
    [question('quantity', 'several'), { kind: 'query', field: 'repeats' }],
    [question('total', 'all'), { kind: 'query', field: 'total' }],
    [question('changes', 'all'), { kind: 'query', field: 'changes' }],
    [question('status', 'all'), { kind: 'query', field: 'status' }],
    // A question about the whole bill needs no scope, and its scope changes nothing.
    [question('total', 'named'), { kind: 'query', field: 'total' }],
    [question('status', 'store'), { kind: 'query', field: 'status' }],
    // What changed and how a request stands are told for the whole bill.
    [question('changes', 'named', ['r1']), { kind: 'query', field: 'changes' }],
    [question('status', 'named', ['r2']), { kind: 'query', field: 'status' }],
    // One item listed twice is one item.
    [
      question('linePrice', 'named', ['r1', 'r1']),
      { kind: 'query', field: 'linePrice', ref: 'r1' },
    ],
  ])('[F02] that one fact answers is a query: %j', (asked, intent) => {
    expect(intentOfReply(asks([asked]))).toEqual(intent);
  });

  it('[F02] about a named item that is not told is a question back, but for whether it is on the bill and for what nobody can tell', () => {
    const ofItems = OPEN_ASKS.filter(
      (ask) =>
        !['total', 'totalBeforeDiscounts', 'discountsTotal', 'changes', 'status'].includes(ask),
    );
    expect(ofItems.length).toBeGreaterThan(10);
    for (const ask of ofItems) {
      const asked = question(ask, 'named', [], ask === 'totalIfChange' ? 1 : 0);
      const expected =
        ask === 'onBill' || ask === 'noData' ? questions(asked) : { kind: 'clarify' };
      expect(intentOfReply(asks([asked])), ask).toEqual(expected);
    }
  });

  it.each([
    question('line', 'all'),
    question('line', 'named', ['r1']),
    question('line', 'store'),
    question('quantity', 'all'),
    question('quantity', 'named', ['r1', 'r2']),
    question('discount', 'offered'),
    question('offer', 'named', ['r1']),
    question('onBill', 'named', ['s1']),
    // The facts of a query are those of a line on the bill.
    question('unitPrice', 'named', ['s1']),
    question('size', 'named', ['s2']),
    question('itemCount', 'all'),
    question('unitCount', 'discounted'),
    question('sum', 'named', ['r1', 'r3']),
    question('dearest', 'all'),
    question('cheapest', 'store'),
    question('mostUnits', 'all'),
    question('totalBeforeDiscounts', 'all'),
    question('discountsTotal', 'all'),
    question('totalIfQuantity', 'named', ['r1'], 4),
    question('totalIfQuantity', 'named', ['r1'], 0),
    question('totalIfChange', 'named', ['r1'], -2),
    question('totalIfRemoved', 'named', ['r1', 'r2']),
    question('totalIfOffer', 'offered'),
    question('noData', 'named', ['r1']),
  ])('[F02] of any other sort stays an open question: %j', (asked) => {
    expect(intentOfReply(asks([asked]))).toEqual(questions(asked));
  });

  it.each([
    ['a quantity above the range', question('totalIfQuantity', 'named', ['r1'], 100)],
    ['a quantity below none', question('totalIfQuantity', 'named', ['r1'], -1)],
    ['no change where one is asked about', question('totalIfChange', 'named', ['r1'], 0)],
    ['a change beyond the range', question('totalIfChange', 'named', ['r1'], -100)],
    ['the total of the bill with an item', question('total', 'named', ['r1'])],
    ['the total of the bill with an item, of all', question('total', 'all', ['r1'])],
    [
      'the total before discounts with an item',
      question('totalBeforeDiscounts', 'discounted', ['r1']),
    ],
    ['all discounts with an item', question('discountsTotal', 'named', ['r1'])],
  ])('[F02] that contradicts itself is invalid: %s', (_name, asked) => {
    expect(intentOfReply(asks([asked]))).toBe('invalid');
    // Also when another question of the same sentence is well formed.
    expect(intentOfReply(asks([question('total', 'all'), asked]))).toBe('invalid');
  });

  it('[F02] a number is left out of every question that uses none', () => {
    const uses = ['totalIfQuantity', 'totalIfChange'];
    const free = OPEN_ASKS.filter((ask) => !uses.includes(ask));
    expect(free).toHaveLength(OPEN_ASKS.length - uses.length);
    const isOfBill = (ask: string): boolean =>
      ['total', 'totalBeforeDiscounts', 'discountsTotal', 'changes', 'status'].includes(ask);
    for (const ask of free) {
      for (const number of [2, -1, 500]) {
        const items = isOfBill(ask) ? [] : ['r1'];
        const of = isOfBill(ask) ? 'all' : 'named';
        const given = intentOfReply(asks([question(ask, of, items, number)]));
        expect(given, ask).not.toBe('invalid');
        expect(given, ask).toEqual(intentOfReply(asks([question(ask, of, items)])));
      }
    }
  });

  it.each([
    [question('offer', 'offered', ['r2']), questions(question('offer', 'named', ['r2']))],
    [question('line', 'all', ['r1', 's1']), questions(question('line', 'named', ['r1', 's1']))],
    [
      question('totalIfOffer', 'offered', ['r2']),
      questions(question('totalIfOffer', 'named', ['r2'])),
    ],
    [
      question('totalIfQuantity', 'all', ['r1'], 3),
      questions(question('totalIfQuantity', 'named', ['r1'], 3)),
    ],
    [question('onBill', 'removed', ['r1']), questions(question('onBill', 'named', ['r1']))],
    [question('onBill', 'store', ['s2']), questions(question('onBill', 'named', ['s2']))],
    [question('discount', 'discounted', ['r1']), { kind: 'query', field: 'discount', ref: 'r1' }],
    [question('discount', 'all', ['r1']), { kind: 'query', field: 'discount', ref: 'r1' }],
    [question('quantity', 'several', ['r1']), { kind: 'query', field: 'quantity', ref: 'r1' }],
  ])('[F02] that lists items is about those, whatever its scope: %j', (asked, intent) => {
    expect(intentOfReply(asks([asked]))).toEqual(intent);
  });
});

describe('several questions', () => {
  it('[F02] stay in the order in which they were listed, however many there are', () => {
    const list = [
      question('linePrice', 'named', ['r2']),
      question('discount', 'named', ['r1']),
      question('total', 'all'),
      question('noData', 'named', ['r1']),
      question('line', 'all'),
    ];
    for (const count of [2, 3, 5]) {
      expect(intentOfReply(asks(list.slice(0, count)))).toEqual(questions(...list.slice(0, count)));
    }
    expect(intentOfReply(asks([...list].reverse()))).toEqual(questions(...[...list].reverse()));
  });

  it('[F02] keep one whose item is not told, for the application to ask about', () => {
    const list = [question('linePrice', 'named'), question('total', 'all')];
    expect(intentOfReply(asks(list))).toEqual(questions(...list));
  });
});

describe('one request', () => {
  it.each([
    [request('setQuantity', ['r1'], 2), { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 2 }],
    [request('setQuantity', ['r1'], 0), { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 0 }],
    [
      request('setQuantity', ['r1'], 99),
      { kind: 'quantityDraft', ref: 'r1', absoluteQuantity: 99 },
    ],
    [
      request('changeQuantity', ['r1'], -1),
      { kind: 'relativeQuantityDraft', ref: 'r1', delta: -1 },
    ],
    [
      request('changeQuantity', ['r1'], 99),
      { kind: 'relativeQuantityDraft', ref: 'r1', delta: 99 },
    ],
    [request('remove', ['r1']), { kind: 'removeDraft', ref: 'r1' }],
    [request('remove', ['r1', 'r1']), { kind: 'removeDraft', ref: 'r1' }],
    // Removing some of an item is never read as removing all of it.
    [request('remove', ['r1'], 1), { kind: 'relativeQuantityDraft', ref: 'r1', delta: -1 }],
    [request('remove', ['r1'], -2), { kind: 'relativeQuantityDraft', ref: 'r1', delta: -2 }],
    [request('remove', ['r1'], 99), { kind: 'relativeQuantityDraft', ref: 'r1', delta: -99 }],
    [request('checkPrice', ['r2']), { kind: 'reviewDraft', ref: 'r2', subject: 'price' }],
    [request('checkDiscount', ['r2']), { kind: 'reviewDraft', ref: 'r2', subject: 'discount' }],
    // A price that the caller said is no part of a check.
    [request('checkPrice', ['r2'], 300), { kind: 'reviewDraft', ref: 'r2', subject: 'price' }],
    // The application refuses an item that is not on the bill.
    [request('remove', ['s1']), { kind: 'removeDraft', ref: 's1' }],
    [request('add', ['s1'], 1), { kind: 'addDraft', ref: 's1', quantity: 1 }],
    [request('add', ['s1'], 2), { kind: 'addDraft', ref: 's1', quantity: 2 }],
    [request('add', ['s2'], 99), { kind: 'addDraft', ref: 's2', quantity: 99 }],
    [request('add', ['s1', 's1'], 2), { kind: 'addDraft', ref: 's1', quantity: 2 }],
    // No number said is one unit.
    [request('add', ['s1']), { kind: 'addDraft', ref: 's1', quantity: 1 }],
    // Whether the item is on the bill is for the application to find out.
    [request('add', ['r1'], 2), { kind: 'addDraft', ref: 'r1', quantity: 2 }],
    [request('add', ['r1']), { kind: 'addDraft', ref: 'r1', quantity: 1 }],
  ])('[F04] is the draft it stands for: %j', (asked, intent) => {
    expect(intentOfReply(asks([], [asked]))).toEqual(intent);
  });

  it('[F04] that lists no single item asks which one is meant, whatever it asks for', () => {
    expect(OF_AN_ITEM).toHaveLength(REPLY_REQUESTS.length - 1);
    for (const action of OF_AN_ITEM) {
      for (const items of [[], ['r1', 'r2'], ['r1', 's1', 'r2']]) {
        for (const number of [0, 2, 150]) {
          expect(intentOfReply(asks([], [request(action, items, number)]))).toEqual({
            kind: 'clarify',
            change: 'item',
          });
        }
      }
    }
  });

  it.each([
    [request('changeQuantity', ['r1'], 0), 'count'],
    [request('remove', ['r1'], 100), 'range'],
    [request('remove', ['r1'], -100), 'range'],
    [request('setQuantity', ['r1'], 100), 'range'],
    [request('setQuantity', ['r1'], -1), 'range'],
    [request('changeQuantity', ['r1'], 100), 'range'],
    [request('changeQuantity', ['r1'], -100), 'range'],
    [request('add', ['r1'], 100), 'range'],
    [request('add', ['r1'], -1), 'range'],
  ])(
    '[F04] with no count, or none that a line can hold, says what it lacks: %j',
    (asked, change) => {
      expect(intentOfReply(asks([], [asked]))).toEqual({ kind: 'clarify', change, ref: 'r1' });
    },
  );
});

describe('a call for the cashier', () => {
  const draft = (asked: Request) => intentOfReply(asks([], [asked]));
  const ofItem = (topic: RequestTopic) => (LINE_TOPICS as readonly RequestTopic[]).includes(topic);

  it.each(REQUEST_TOPICS)('[F04] about "%s" is a draft of that topic', (topic) => {
    expect(draft(call(topic))).toEqual({ kind: 'topicDraft', topic });
  });

  it.each(REQUEST_TOPICS)('[F04] about "%s" keeps one item only where it can have one', (topic) => {
    for (const ref of ['r1', 's1']) {
      const expected = ofItem(topic)
        ? { kind: 'topicDraft', topic, ref }
        : { kind: 'topicDraft', topic };
      expect(draft(call(topic, [ref]))).toEqual(expected);
      expect(draft(call(topic, [ref, ref]))).toEqual(expected);
    }
  });

  it.each(REQUEST_TOPICS)('[F04] about "%s" goes without an item when several fit', (topic) => {
    for (const refs of [
      ['r1', 'r2'],
      ['r1', 's1', 'r2'],
    ]) {
      expect(draft(call(topic, refs))).toEqual({ kind: 'topicDraft', topic });
    }
  });

  it('[F04] leaves a number out, whatever it is', () => {
    for (const number of [1, -1, 150]) {
      expect(draft(call('bag', [], number))).toEqual({ kind: 'topicDraft', topic: 'bag' });
    }
  });

  it('[T12] that does not say what about is invalid, also beside other tasks', () => {
    for (const items of [[], ['r1'], ['r1', 'r2']]) {
      expect(draft(call('none', items))).toBe('invalid');
    }
    expect(intentOfReply(asks([question('total', 'all')], [call('none')]))).toBe('invalid');
    expect(intentOfReply(asks([], [request('remove', ['r1']), call('none')]))).toBe('invalid');
  });

  it('[F04] a topic beside any other request is left out', () => {
    for (const action of OF_AN_ITEM) {
      const plain = draft(request(action, ['r1'], 1));
      expect(plain, action).not.toBe('invalid');
      for (const topic of REQUEST_TOPICS) {
        expect(draft({ ...request(action, ['r1'], 1), topic }), action).toEqual(plain);
      }
    }
  });

  it('[F04] stands among several tasks in its place', () => {
    expect(
      intentOfReply(
        asks(
          [question('total', 'all')],
          [request('add', ['s1']), call('itemReplacement', ['r1']), call('bag')],
        ),
      ),
    ).toEqual({
      kind: 'several',
      questions: [{ ask: 'total', of: 'all', refs: [], number: 0 }],
      requests: [
        { kind: 'addDraft', ref: 's1', quantity: 1 },
        { kind: 'topicDraft', topic: 'itemReplacement', ref: 'r1' },
        { kind: 'topicDraft', topic: 'bag' },
      ],
    });
  });
});

describe('several tasks with a request among them', () => {
  it('[F04] list the questions and the requests, each in the order said', () => {
    expect(
      intentOfReply(
        asks(
          [question('total', 'all'), question('linePrice', 'named', ['r1'])],
          [request('remove', ['r2']), request('checkDiscount', ['r1'])],
        ),
      ),
    ).toEqual({
      kind: 'several',
      questions: [
        { ask: 'total', of: 'all', refs: [], number: 0 },
        { ask: 'linePrice', of: 'named', refs: ['r1'], number: 0 },
      ],
      requests: [
        { kind: 'removeDraft', ref: 'r2' },
        { kind: 'reviewDraft', ref: 'r1', subject: 'discount' },
      ],
    });
  });

  it('[F04] keep what each request lacks', () => {
    expect(
      intentOfReply(
        asks(
          [],
          [
            request('remove', ['r1', 'r2']),
            request('changeQuantity', ['r1']),
            request('setQuantity', ['r2'], 120),
          ],
        ),
      ),
    ).toEqual({
      kind: 'several',
      questions: [],
      requests: [
        { kind: 'clarify', change: 'item' },
        { kind: 'clarify', change: 'count', ref: 'r1' },
        { kind: 'clarify', change: 'range', ref: 'r2' },
      ],
    });
  });

  it('[F04] a question that contradicts itself makes the whole reply invalid, so no request is made of the rest', () => {
    expect(
      intentOfReply(asks([question('total', 'named', ['r1'])], [request('remove', ['r1'])])),
    ).toBe('invalid');
  });

  it('[F04] neither a question nor a request is invalid', () => {
    expect(intentOfReply(asks([]))).toBe('invalid');
  });
});

describe('the other replies', () => {
  it('[F04] a plain reply is itself', () => {
    for (const kind of PLAIN_REPLIES) {
      expect(INTENT_KINDS).toContain(kind);
      expect(intentOfReply({ intent: { kind } })).toEqual({ kind });
    }
  });

  it('[F03] how much is read: one word for each setting, and nothing beside it', () => {
    expect(READING_REPLIES.map((kind) => intentOfReply({ intent: { kind } }))).toEqual([
      { kind: 'reading', level: 'items' },
      { kind: 'reading', level: 'totals' },
      { kind: 'reading', level: 'nothing' },
    ]);
    expect(intentOfReply({ intent: { kind: 'READTOTALS' } })).toEqual({
      kind: 'reading',
      level: 'totals',
    });
    for (const more of [{ level: 'totals' }, { items: [] }, { items: ['r1'] }]) {
      expect(intentOfReply({ intent: { kind: 'readItems', ...more } })).toBe('invalid');
    }
    expect(intentOfReply({ intent: { kind: 'reading', level: 'items' } })).toBe('invalid');
  });

  it('[F05] a watch of one item is a watch, and of any other number a question back', () => {
    const watch = (...items: string[]): unknown => ({ intent: { kind: 'watch', items } });
    expect(intentOfReply(watch('r2'))).toEqual({ kind: 'watch', ref: 'r2' });
    expect(intentOfReply(watch('r2', 'r2'))).toEqual({ kind: 'watch', ref: 'r2' });
    expect(intentOfReply(watch())).toEqual({ kind: 'clarify' });
    expect(intentOfReply(watch('r1', 'r2'))).toEqual({ kind: 'clarify' });
  });

  it.each([
    [[], [], {}],
    [['repeats'], [], { repeats: true }],
    [[], ['discounts'], { discounts: false }],
    [['discounts'], ['repeats'], { discounts: true, repeats: false }],
    [['repeats', 'discounts', 'repeats'], [], { repeats: true, discounts: true }],
  ])('[F05] alerts on %j and off %j', (turnOn, turnOff, settings) => {
    expect(intentOfReply({ intent: { kind: 'alerts', turnOn, turnOff } })).toEqual({
      kind: 'alerts',
      ...settings,
    });
  });

  it('[F05] one alert both on and off is invalid', () => {
    for (const setting of REPLY_SETTINGS) {
      expect(
        intentOfReply({
          intent: { kind: 'alerts', turnOn: ['repeats', 'discounts'], turnOff: [setting] },
        }),
      ).toBe('invalid');
    }
  });
});

describe('the capitals of a closed word', () => {
  const styles: readonly ((word: string) => string)[] = [
    (word) => word.toUpperCase(),
    (word) => word.toLowerCase(),
    (word) => word.charAt(0).toUpperCase() + word.slice(1),
  ];

  it('[F04] do not matter, for any word of any list', () => {
    for (const style of styles) {
      for (const ask of OPEN_ASKS) {
        for (const of of QUESTION_SCOPES) {
          for (const items of [[], ['r1']]) {
            const written = asks([question(style(ask), style(of), items, 0)]);
            expect(intentOfReply(written)).toEqual(intentOfReply(asks([question(ask, of, items)])));
          }
        }
      }
      for (const action of REPLY_REQUESTS) {
        for (const topic of REPLY_TOPICS) {
          const asked = { ...request(action, ['r1']), topic };
          const written = { ...asked, do: style(action), topic: style(topic) };
          expect(intentOfReply(asks([], [written]))).toEqual(intentOfReply(asks([], [asked])));
        }
      }
      for (const kind of PLAIN_REPLIES) {
        expect(intentOfReply({ intent: { kind: style(kind) } })).toEqual({ kind });
      }
      expect(
        intentOfReply({
          intent: { kind: style('alerts'), turnOn: [style('repeats')], turnOff: [] },
        }),
      ).toEqual({ kind: 'alerts', repeats: true });
      expect(intentOfReply({ intent: { kind: style('watch'), items: ['r1'] } })).toEqual({
        kind: 'watch',
        ref: 'r1',
      });
    }
  });

  it('[F04] matter in a property name, and a reference stays as it came', () => {
    expect(intentOfReply({ intent: { Kind: 'help' } })).toBe('invalid');
    expect(intentOfReply({ Intent: { kind: 'help' } })).toBe('invalid');
    expect(intentOfReply(asks([], [request('remove', ['R1'])]))).toEqual({
      kind: 'removeDraft',
      ref: 'R1',
    });
  });
});

describe('a reply that is not the form', () => {
  const good = question('linePrice', 'named', ['r1']);
  const noNumber = { ask: good.ask, of: good.of, items: good.items };

  it.each<readonly [string, unknown]>([
    ['an unknown kind', { intent: { kind: 'confirm' } }],
    ['a kind of the intent that the form does not have', { intent: { kind: 'removeDraft' } }],
    ['an unknown question', asks([{ ...good, ask: 'price' }])],
    ['an unknown scope', asks([{ ...good, of: 'any' }])],
    ['an unknown request', asks([], [request('approve', ['r1'])])],
    ['an unknown topic', asks([], [call('refund')])],
    [
      'an unknown topic beside a request that needs none',
      asks([], [{ ...request('remove', ['r1']), topic: 'x' }]),
    ],
    ['a request without a topic', asks([], [{ do: 'remove', items: ['r1'], number: 0 }])],
    ['null for a topic', asks([], [{ ...request('remove', ['r1']), topic: null }])],
    ['a list of topics', asks([], [{ ...call('bag'), topic: ['bag'] }])],
    ['words of the caller beside a topic', asks([], [{ ...call('talk'), note: 'x' }])],
    ['an unknown alert', { intent: { kind: 'alerts', turnOn: ['prices'], turnOff: [] } }],
    ['a word with a space', asks([{ ...good, ask: ' linePrice' }])],
    ['an unknown property in a question', asks([{ ...good, note: 'x' }])],
    ['an unknown property in a request', asks([], [{ ...request('remove', ['r1']), sure: true }])],
    ['an unknown property in the intent', { intent: { kind: 'help', note: 'x' } }],
    ['an unknown property beside the intent', { intent: { kind: 'help' }, note: 'x' }],
    ['a missing number', asks([noNumber])],
    ['a missing list of requests', { intent: { kind: 'asks', questions: [good] } }],
    ['a missing list of items', { intent: { kind: 'watch' } }],
    ['null for a list', { intent: { kind: 'asks', questions: [good], requests: null } }],
    ['null for a number', asks([{ ...good, number: null }])],
    ['a number in a text', asks([{ ...good, number: '0' }])],
    ['a number that is not whole', asks([], [request('setQuantity', ['r1'], 1.5)])],
    ['a number that is no number', asks([], [request('setQuantity', ['r1'], Number.NaN)])],
    ['one item that is not in a list', asks([{ ...good, items: 'r1' }])],
    ['an item that is no text', asks([{ ...good, items: [1] }])],
    ['an empty reference', asks([{ ...good, items: [''] }])],
    ['a word in a list', { intent: { kind: ['help'] } }],
    ['the intent in a list', { intent: [{ kind: 'help' }] }],
    ['no envelope', { kind: 'help' }],
    ['no intent', {}],
    ['a null intent', { intent: null }],
  ])('[T12] is invalid: %s', (_name, reply) => {
    expect(intentOfReply(reply)).toBe('invalid');
  });

  it('[T12] never throws, whatever it is given', () => {
    const circular: Record<string, unknown> = { kind: 'asks' };
    circular['intent'] = circular;
    const throwing = Object.defineProperty({}, 'intent', {
      enumerable: true,
      get: () => {
        throw new Error('cannot be read');
      },
    });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const deep = Array.from({ length: 50_000 }).reduce<unknown>((inner) => [inner], 'x');
    const values: readonly unknown[] = [
      ...[undefined, null, true, 0, Number.NaN, 7n, '', 'help', Symbol('s'), () => 'x', [], {}],
      ...[new Date(0), new Map([['intent', 1]]), circular, throwing, proxy, deep],
      ...[{ intent: circular }, { intent: throwing }, { intent: deep }, { intent: Symbol('s') }],
      JSON.parse('{"intent":{"kind":"help","__proto__":{"x":1}}}'),
      { intent: { kind: '__proto__' } },
      { intent: { kind: 'constructor' } },
    ];
    for (const value of values) expect(intentOfReply(value)).toBe('invalid');
  });

  it('[T15] gives nothing that the intent schema does not accept, over every form of one or two tasks', () => {
    const items = [[], ['r1'], ['s1'], ['r1', 'r2']];
    const numbers = [0, 1, -1, 99, 100];
    const everyQuestion = OPEN_ASKS.flatMap((ask) =>
      QUESTION_SCOPES.flatMap((of) =>
        items.flatMap((refs) => numbers.map((number) => question(ask, of, refs, number))),
      ),
    );
    const everyRequest = [
      ...OF_AN_ITEM.map((action) => request(action, [])),
      ...REQUEST_TOPICS.map((topic) => call(topic)),
    ].flatMap((one) =>
      items.flatMap((refs) => numbers.map((number) => ({ ...one, items: refs, number }))),
    );
    const replies = [
      ...everyQuestion.map((one) => asks([one])),
      ...everyRequest.map((one) => asks([], [one])),
      ...everyRequest.map((one) => asks([question('total', 'all')], [one])),
    ];
    let accepted = 0;
    for (const reply of replies) {
      const before = JSON.stringify(reply);
      const intent = intentOfReply(reply);
      // Pure: the reply is not changed, and the same reply gives the same intent.
      expect(JSON.stringify(reply)).toBe(before);
      expect(intentOfReply(reply)).toEqual(intent);
      if (intent === 'invalid') continue;
      accepted += 1;
      expect(IntentSchema.parse(intent)).toEqual(intent);
    }
    expect(accepted).toBeGreaterThan(300);
    // A request is never invalid because of its number: it says what it lacks.
    for (const one of everyRequest) expect(intentOfReply(asks([], [one]))).not.toBe('invalid');
  });
});
