import {
  EXPIRED_REASONS,
  FAILED_REASONS,
  LINE_REQUEST_KINDS,
  QUESTION_SCOPES,
  REQUEST_STATUSES,
  isAddition,
  type LineId,
  type LineRequest,
  type LineRequestKind,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { isPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it, vi } from 'vitest';

import type { AppLogger } from '../../../logging/index.js';
import {
  DRAFT_REFUSALS,
  type BasketFacts,
  type BasketView,
  type DraftRefusal,
  type LineChangeFacts,
  type LineFacts,
  type OpenQuestion,
  type Question,
  type SpokenItem,
} from '../../../services/facade.js';
import { createAlertsDialog } from '../../dialog/alerts/index.js';
import { callHarness, type CallHarness } from '../../dialog/alerts/test-support.js';
import { createDraftDialog } from '../../dialog/draft/index.js';
import { draftRefusalText } from '../../dialog/draft/spoken.js';
import { createGuidedMenu } from '../../dialog/guided/index.js';
import { createOutcomesDialog } from '../../dialog/outcomes/index.js';
import {
  refusalText,
  resolutionText,
  statedByRefusal,
  type FailureForm,
} from '../../dialog/resolve/index.js';
import {
  RESOLVE_REFUSALS,
  type AlertsDialog,
  type DialogDeps,
  type ResolveRefusal,
} from '../../dialog/types.js';
import { amountInWords } from '../../templates/amount.js';
import { openAnswer, queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import {
  AMOUNT_SAID,
  MORE_SHAPES,
  MORE_STATUSES,
  OPEN_BILLS,
  SKU,
  UNAVAILABLE,
  additionRequest,
  change,
  everyOpenQuestion,
  item,
  keyOf,
  line,
  lineIdOf,
  moreRequests,
  request,
  sampleView,
  sizeLabel,
  topicRequest,
  view,
} from '../../templates/query/test-support.js';
import { sumInWords } from '../../templates/query/words.js';
import {
  createSpokenFacts,
  statedByOpen,
  statedByStatus,
  statedFrom,
  type FactsSession,
  type SaidLine,
  type SpokenFactsDeps,
} from './index.js';

/*
 * What a line tells the call's record of spoken facts about its own words, held against the words
 * themselves, and that a record does nothing before it is told something, and nothing to the call
 * when everything it is handed fails. What it says, and when, is in `record.test.ts`.
 *
 * The status of a request is worded by one function (`requestStatusAnswer`) and what it states is
 * worked out by another (`statedByStatus`), from the same request and view. So the expectations
 * here are read out of the words, twice: by what each sentence says, where a sentence this file
 * does not know fails the test; and by which fact of the bill, changed alone, changes the words.
 * The answers to questions, the review total, the refusals, the alerts and the item line of the
 * keypad menu are held against their words in the same two ways.
 */

const COFFEE: LineId = lineIdOf(SKU.coffee);
const DISCOUNT = 4_000;

type Field = Question['field'];

/* ------------------------------------------------------------------------------------------ *
 * What the sentences of a status say of the bill
 * ------------------------------------------------------------------------------------------ */

/** Every sentence of a request's status that gives a fact of the bill, with the fact it gives. */
const FACTS: readonly (readonly [RegExp, Field])[] = [
  [/^[A-Z][a-z -]+ (?:is|are) on the register\.$/, 'quantity'],
  [/^.+ is no longer on (?:the|your) bill\.$/, 'quantity'],
  [/^.+ was already removed from your bill\.$/, 'quantity'],
  [/^Your bill (?:now|already) shows (?!a discount )[a-z -]+\.$/, 'quantity'],
  // An item with its price, which stands for the quantity and the discount too.
  [
    /^Your bill (?:now |already )?shows [a-z -]+ of [a-z ]+, (?!price unavailable)[a-z -]+(?:, after a discount of [a-z -]+)?\.$/,
    'linePrice',
  ],
  [/^Your bill (?:now |already )?shows [a-z -]+ of [a-z ]+, price unavailable\.$/, 'quantity'],
  [/^Your bill (?:now|already) shows a discount of .+ on .+\.$/, 'discount'],
  [/^No discount was added\.$/, 'discount'],
  [/^The bill shows (?:no discount|a discount of .+) on .+\.$/, 'discount'],
  [/^The unit price of .+ is .+\.$/, 'unitPrice'],
  [/^Your current total is .+\.$/, 'total'],
];

/** Every other sentence of a request's status: it gives no fact of the bill. */
const NO_FACT: readonly RegExp[] = [
  /^You have not sent a request on this call\.$/,
  /^Sending your request\.$/,
  /^Your request is on the cashier’s screen\.$/,
  /^The simulated cashier received your request\.$/,
  /^The simulated cashier received your request and is checking it\.$/,
  /^Your request was delivered\.$/,
  /^The cashier would like to check the item with you\.$/,
  /^The cashier would like to check with you\.$/,
  /^The cashier would like to check your request for [a-z ]+ with you\.$/,
  /^Approved\.$/,
  /^I’m waiting for the register\.$/,
  /^I can’t confirm the change yet\.$/,
  /^Please check with the cashier\.$/,
  /^The register confirmed your request\.$/,
  /^Current bill details are unavailable right now\.$/,
  /^The cashier reviewed the (?:[a-z ]+ )?offer\.$/,
  /^The cashier reviewed your discount request for [a-z ]+\.$/,
  /^No change was made\.$/,
  /^The cashier reviewed the price(?: of [a-z ]+)? and made no change\.$/,
  /^The cashier reviewed your request and made no change\.$/,
  /^The cashier marked your request as done\.$/,
  /^The simulated cashier has seen your request\.$/,
  /^In this demo nobody acts on it\.$/,
  /^The cashier declined your request(?: for [a-z ]+)?\.$/,
  /^You withdrew your request(?: for [a-z ]+)?\.$/,
  // The item scanned again as another line: no later change makes the first untrue, and the second
  // gives no quantity.
  /^[A-Z][a-z ]+ was removed and added again\.$/,
  /^The quantity of [a-z ]+ is unavailable right now\.$/,
  /^Your request(?: for [a-z ]+)? was closed, because the item changed on the bill\.$/,
  // How many of the item were asked for, which is no fact of the bill.
  /^Your request(?: for [a-z -]+ of [a-z ]+)? was closed\.$/,
  /^Your request(?: for [a-z ]+)? expired before the cashier acted on it\.$/,
  /^Your request(?: for [a-z ]+)? was cancelled, because the (?:checkout was (?:reset|cancelled)|call ended)\.$/,
  /^You can make a new request\.$/,
  /^The register could not make the change(?: to [a-z ]+)?, because the (?:checkout is closed|quantity was out of range)\.$/,
  /^The offer could not be applied(?: to [a-z ]+)?\.$/,
  /^The register rejected the change(?: to [a-z ]+)?\.$/,
  /^The register could not add [a-z ]+(?:, because the (?:checkout is closed|quantity was out of range))?\.$/,
];

/** The facts the words give, in their order. A sentence that is in neither list fails the test. */
function givenBy(words: string): Field[] {
  const fields: Field[] = [];
  for (const sentence of words.split(/(?<=\.) /)) {
    const facts = FACTS.filter(([pattern]) => pattern.test(sentence)).map(([, field]) => field);
    const known = facts.length + NO_FACT.filter((pattern) => pattern.test(sentence)).length;
    expect(known, `a sentence of a status this test knows, once: ${sentence}`).toBe(1);
    fields.push(...facts);
  }
  return fields;
}

/* ------------------------------------------------------------------------------------------ *
 * What the sentences of an answer say of the bill
 * ------------------------------------------------------------------------------------------ */

const TOTAL: Question = { field: 'total' };

const ON_REGISTER = /^[A-Z][a-z -]+ (?:is|are) on the register\.$/;

/** For each question, every sentence that gives its answer. */
const ANSWERS: Readonly<Record<Field, readonly RegExp[]>> = {
  quantity: [ON_REGISTER],
  size: [/^.+ comes in an? .+\.$/],
  unitPrice: [/^The unit price of [a-z ]+ is [a-z ,-]+ (?:rupees?|paise|paisa), for one [a-z]+\.$/],
  linePrice: [/^The line price of [a-z ]+ is [a-z ,-]+ (?:rupees?|paise|paisa), for [a-z ,-]+\.$/],
  total: [/^Your current total is .+\.$/],
  discount: [
    /^[A-Z][a-z ]+ has a discount of .+\.$/,
    /^No item discount is listed (?:on your bill|for .+)\.$/,
    // The store's offer that is not on the line yet, and that the line has no discount.
    /^[A-Z][a-z ]+ has an offer of .+ off, which is not on your bill(?: yet)?\.$/,
    /^(?:Every item on your bill is at its full price now|[A-Z][a-z ]+ is at its full price on your bill)\.$/,
    /^No items are on the bill\.$/,
  ],
  repeats: [
    ON_REGISTER,
    /^Every item on the bill has a quantity of one\.$/,
    /^No items are on the bill\.$/,
  ],
  changes: [
    /^No item on the bill has changed since you connected\.$/,
    /^Here (?:is the latest change|are the latest changes, oldest first)\.$/,
    /^.+ (?:was|were) (?:added|updated|added and then removed from the bill)\.$/,
    /^.+ was removed from the bill\.$/,
    /^.+ changed from .+ to .+\.$/,
    /^.+ (?:now has a discount of .+|no longer has a discount)\.$/,
  ],
};

const FIELDS = Object.keys(ANSWERS) as Field[];

/** The one sentence of an answer that gives another fact than the one asked about: the quantity. */
const OFF_THE_BILL = /^[A-Z][a-z ]+ is no longer on the bill\.$/;

/** Every other sentence of an answer: the item's name, why a fact is not given, and what is meant. */
const BESIDE_IT: readonly RegExp[] = [
  /^(?:Instant coffee|Rice|Bread|Tea)\.$/,
  /^[A-Z][a-z ]+ was removed and added again\.$/,
  /^No items are on the bill\.$/,
  /^Please say which item you mean\.$/,
  /^The item you asked about is not on the bill\.$/,
  /^[A-Z][a-z ]+ (?:is|are) unavailable, because the (?:price|discount) information is incomplete\.$/,
  /^[A-Z][a-z ]+ (?:is|are) unavailable right now\.$/,
  // Of the store's offers, and what the caller can do: nothing that a later bill makes false.
  /^You can ask the cashier for (?:it|them)\.$/,
  /^The store's (?:other )?offers cannot be checked right now\.$/,
  /^The store's offer for it cannot be applied\.$/,
];

const sentencesOf = (words: string): string[] => words.split(/(?<=\.) /);

/** What the words of an answer give. A sentence that this file does not know fails the test. */
function answeredBy(question: Question, words: string): Question[] {
  let given = false;
  let off = false;
  for (const sentence of sentencesOf(words)) {
    const gives = ANSWERS[question.field].some((pattern) => pattern.test(sentence));
    const isOff = OFF_THE_BILL.test(sentence);
    const known = gives || isOff || BESIDE_IT.some((pattern) => pattern.test(sentence));
    expect(known, `a sentence of an answer this test knows: ${sentence}`).toBe(true);
    given ||= gives;
    off ||= isOff;
  }
  if (given) return [question];
  return off ? [{ field: 'quantity', lineId: COFFEE }] : [];
}

/** A line with one of its facts changed, and nothing else. */
function altered(each: LineFacts, field: Field): LineFacts {
  switch (field) {
    case 'quantity':
      return { ...each, quantity: each.quantity + 5 };
    case 'size':
      return { ...each, item: { ...each.item, size: sizeLabel('750 g') } };
    case 'unitPrice':
      return { ...each, unitPricePaise: each.unitPricePaise + 1_000 };
    case 'linePrice':
      return { ...each, linePricePaise: each.linePricePaise + 1_000 };
    case 'discount':
      return { ...each, discountPaise: each.discountPaise + 1_000 };
    default:
      throw new Error('not a fact of one line');
  }
}

/**
 * The bill with the fact a question asks about changed alone, and that fact. About a line off the
 * bill the fact is its quantity, and it is changed by putting the line back; when its item was
 * scanned again, the fact is the new line's. A bill that does not hold the line, and a question that
 * needs a line and has none, have no such fact: every line is changed then.
 */
function factChanged(
  bill: BasketFacts,
  question: Question,
): { readonly fact: Question; readonly changed: BasketFacts } {
  const { field, lineId } = question;
  const added = line(SKU.filterCoffee, { quantity: 5, discountPaise: 1_000 });
  const withAdded = { ...bill, lines: [...bill.lines, added] };
  if (field === 'total') {
    return { fact: question, changed: { ...bill, totalPaise: bill.totalPaise + 1_000 } };
  }
  if (field === 'changes') {
    return {
      fact: question,
      changed: { ...bill, changes: [...bill.changes, change(null, added)] },
    };
  }
  if (field === 'repeats' || (field === 'discount' && lineId === undefined)) {
    return { fact: question, changed: withAdded };
  }
  const shown =
    bill.lines.find((each) => each.lineId === lineId) ??
    (bill.removed.some((each) => each.lineId === lineId)
      ? bill.lines.find((each) => each.item.sku === SKU.coffee)
      : undefined);
  const off = bill.removed.find((each) => each.lineId === lineId);
  if (lineId !== undefined && shown === undefined && off !== undefined) {
    const lines = [...bill.lines, altered(off, 'quantity')];
    return { fact: { field: 'quantity', lineId }, changed: { ...bill, lines, removed: [] } };
  }
  const lines = bill.lines.map((each) =>
    shown === undefined || each === shown ? altered(each, field) : each,
  );
  return { fact: question, changed: { ...bill, lines } };
}

/** The question each fact answers: the total is the bill's, the rest are the line's. */
const questionOf = (field: Field): Question =>
  field === 'total' ? { field } : { field, lineId: COFFEE };

/**
 * The line that the words of a status are about: that of the request, whatever became of it since.
 * Only an addition that was closed because the bill showed another number of its item has none: its
 * words are about the line that instant coffee has on this bill, if there is one.
 */
function lineToldOf(each: Request, { lines }: BasketFacts): LineId {
  if (!isAddition(each) || each.status !== 'STALE') return COFFEE;
  const now = lines.find(({ item: { sku }, quantity }) => sku === SKU.coffee && quantity !== 0);
  return now?.lineId ?? COFFEE;
}

/** The facts as the questions they answer, about the line that the words of this status are about. */
const factsOf = (given: readonly Field[], each: Request, bill: BasketFacts): Question[] =>
  given.map((field) => (field === 'total' ? TOTAL : { field, lineId: lineToldOf(each, bill) }));

/** What a line price stands for, and is told with (`statedFrom`): it is stated alone. */
const COUNTED_IN_A_LINE_PRICE: readonly Field[] = ['quantity', 'discount'];
const statedAlone = (given: readonly Field[]): readonly Field[] =>
  given.includes('linePrice')
    ? given.filter((field) => !COUNTED_IN_A_LINE_PRICE.includes(field))
    : given;

/* ------------------------------------------------------------------------------------------ *
 * Requests and bills
 * ------------------------------------------------------------------------------------------ */

/** The kinds a request can have in each status, by the contracts schema. */
const VALID: Readonly<Record<RequestStatus, readonly LineRequestKind[]>> = {
  QUEUED: LINE_REQUEST_KINDS,
  DELIVERED: LINE_REQUEST_KINDS,
  DISCUSS: LINE_REQUEST_KINDS,
  APPROVED_PENDING: ['setQuantity', 'remove', 'discountReview'],
  UNCERTAIN: ['setQuantity', 'remove', 'discountReview'],
  VERIFIED: ['setQuantity', 'remove', 'discountReview'],
  REVIEWED_NO_CHANGE: ['priceReview', 'discountReview'],
  DECLINED: LINE_REQUEST_KINDS,
  WITHDRAWN: LINE_REQUEST_KINDS,
  STALE: LINE_REQUEST_KINDS,
  EXPIRED: LINE_REQUEST_KINDS,
  FAILED: ['setQuantity', 'remove', 'discountReview'],
};

/**
 * Every request about instant coffee of a kind in a status: by command and by hand when verified,
 * for each reason when expired or failed, and confirmed on a line with and without a discount. A
 * pair of kind and status that the schema refuses is made from one it takes, as both functions
 * give words and facts for any request.
 */
function requestsOf(kind: LineRequestKind, status: RequestStatus): LineRequest[] {
  const valid = VALID[status].includes(kind);
  const made = (options: Parameters<typeof request>[1] = {}): LineRequest =>
    valid
      ? request(status, { ...options, kind })
      : { ...request(status, { ...options, kind: VALID[status][0] }), kind };
  const base: LineRequest[] =
    status === 'VERIFIED'
      ? [made({ origin: 'COMMAND' }), made({ origin: 'MANUAL' })]
      : status === 'EXPIRED'
        ? EXPIRED_REASONS.map((expiredReason) => made({ expiredReason }))
        : status === 'FAILED'
          ? FAILED_REASONS.map((failedReason) => made({ failedReason }))
          : [made()];
  return base.flatMap((each) =>
    [0, DISCOUNT].map((discountPaise) => ({
      ...each,
      expected: { ...each.expected, discountPaise },
    })),
  );
}

/**
 * Every request in a status, by what it asks for: about instant coffee, each of the four kinds as
 * `requestsOf` makes it, an addition of it and a topic about its line; and a topic alone. The last
 * three only in the statuses that the schema allows them.
 */
function everyIn(status: RequestStatus): readonly (readonly [string, readonly Request[]])[] {
  return [
    ...LINE_REQUEST_KINDS.map((kind) => [kind, requestsOf(kind, status)] as const),
    ...MORE_SHAPES.filter((shape) => MORE_STATUSES[shape].includes(status)).map(
      (shape) => [shape, moreRequests(shape, status)] as const,
    ),
  ];
}

const OTHERS: readonly LineFacts[] = [line(SKU.rice, { discountPaise: 3_000 }), line(SKU.tea)];

/** Where instant coffee stands on a bill. */
const PLACES: readonly {
  readonly name: string;
  readonly lines: readonly LineFacts[];
  readonly removed: readonly LineFacts[];
}[] = [
  { name: 'two on the bill', lines: [line(SKU.coffee, { quantity: 2 }), ...OTHERS], removed: [] },
  { name: 'one on the bill', lines: [line(SKU.coffee), ...OTHERS], removed: [] },
  {
    name: 'two on the bill with a discount',
    lines: [line(SKU.coffee, { quantity: 2, discountPaise: DISCOUNT }), ...OTHERS],
    removed: [],
  },
  { name: 'off the bill', lines: OTHERS, removed: [line(SKU.coffee, { quantity: 0 })] },
  { name: 'off a bill left empty', lines: [], removed: [line(SKU.coffee, { quantity: 0 })] },
  {
    name: 'off the bill and scanned again as another line',
    lines: [line(SKU.coffee, { quantity: 3, lineId: lineIdOf(SKU.coffee, 2) }), ...OTHERS],
    removed: [line(SKU.coffee, { quantity: 0 })],
  },
  { name: 'not in the view', lines: OTHERS, removed: [] },
  {
    name: 'two on a bill with no discount',
    lines: [line(SKU.coffee, { quantity: 2 })],
    removed: [],
  },
  { name: 'not in the view of an empty bill', lines: [], removed: [] },
];

/** Each place, with and without complete prices and discounts, in each mode and basket state. */
const BILLS: readonly (readonly [string, BasketFacts])[] = PLACES.flatMap(({ name, ...place }) =>
  [true, false].flatMap((pricesComplete) =>
    [true, false].flatMap((discountsComplete) =>
      (['staffed', 'solo'] as const).flatMap((mode) =>
        (['SCANNING', 'READY', 'CLOSED'] as const).map((state) => {
          const data = `prices ${String(pricesComplete)}, discounts ${String(discountsComplete)}`;
          const bill = view({ ...place, pricesComplete, discountsComplete, mode, state });
          return [`${name}, ${data}, ${mode}, ${state}`, bill] as const;
        }),
      ),
    ),
  ),
);

/**
 * Complete bills with a value that is no amount or no quantity of a line, on the bill and on a line
 * scanned again, and one with the largest amounts there are. The register never gives the first:
 * the words leave such a value out.
 */
const OUT_OF_RANGE: readonly (readonly [string, BasketFacts])[] = (() => {
  const coffee = line(SKU.coffee, { quantity: 2, discountPaise: DISCOUNT });
  const amounts = [-1, 0.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER];
  const odd: (readonly [string, Partial<LineFacts>])[] = [
    ...amounts.flatMap((paise) =>
      (['unitPricePaise', 'linePricePaise', 'discountPaise'] as const).map(
        (name) => [`${name} ${String(paise)}`, { [name]: paise }] as const,
      ),
    ),
    ...[2.5, 100].map((quantity) => [`quantity ${String(quantity)}`, { quantity }] as const),
  ];
  const removed = [line(SKU.coffee, { quantity: 0 })];
  const totalPaise = 100_000;
  return [
    ...amounts.map((paise) => {
      const lines = [coffee, ...OTHERS];
      return [`total ${String(paise)}`, view({ lines, totalPaise: paise })] as const;
    }),
    ...odd.flatMap(([name, changes]) => {
      const again = { ...coffee, ...changes, lineId: lineIdOf(SKU.coffee, 2) };
      return [
        [name, view({ lines: [{ ...coffee, ...changes }, ...OTHERS], totalPaise })] as const,
        [
          `${name}, scanned again`,
          view({ lines: [again, ...OTHERS], removed, totalPaise }),
        ] as const,
      ];
    }),
  ];
})();

/* ------------------------------------------------------------------------------------------ *
 * The status of a request
 * ------------------------------------------------------------------------------------------ */

describe('[F08] what the status of a request states is what its words give', () => {
  for (const status of REQUEST_STATUSES) {
    for (const [kind, requests] of everyIn(status)) {
      it(`[F08] ${kind}, ${status}: each fact of the bill in the words is stated and no other, in their order, with the line on the bill and off it, with and without complete prices and discounts`, () => {
        for (const each of requests) {
          for (const [name, bill] of BILLS) {
            const words = requestStatusAnswer(each, bill);
            expect(statedByStatus(each, bill), `${name}: ${words}`).toEqual(
              factsOf(givenBy(words), each, bill),
            );
          }
        }
      });
    }
  }

  it('[F08] each kind of fact is given by some status of these, and some statuses give none', () => {
    const seen = new Map<string, number>();
    for (const status of REQUEST_STATUSES) {
      for (const [, requests] of everyIn(status)) {
        for (const each of requests) {
          for (const [, bill] of BILLS) {
            const key = givenBy(requestStatusAnswer(each, bill)).join(' and ') || 'nothing';
            seen.set(key, (seen.get(key) ?? 0) + 1);
          }
        }
      }
    }
    expect([...seen.keys()].sort()).toEqual([
      'discount',
      'discount and total',
      'linePrice',
      'linePrice and total',
      'nothing',
      'quantity',
      'quantity and total',
      'unitPrice',
    ]);
  });

  it('[F08] of the requests that change or review no line, a topic about a line gives the quantity of its line, once it was declined or withdrawn; an addition how the line of its item stands, once the bill has settled it; a topic alone nothing', () => {
    const seen = new Set<string>();
    for (const shape of MORE_SHAPES) {
      for (const status of MORE_STATUSES[shape]) {
        for (const each of moreRequests(shape, status)) {
          for (const [, bill] of [...BILLS, ...OUT_OF_RANGE]) {
            const given = givenBy(requestStatusAnswer(each, bill)).join(' and ');
            if (given !== '') seen.add(`${shape}, ${status}: ${given}`);
          }
        }
      }
    }
    expect([...seen].sort()).toEqual([
      'a topic about a line, DECLINED: quantity',
      'a topic about a line, WITHDRAWN: quantity',
      'an addition, STALE: linePrice',
      'an addition, STALE: quantity',
      'an addition, VERIFIED: linePrice',
      'an addition, VERIFIED: linePrice and total',
      'an addition, VERIFIED: quantity',
      'an addition, VERIFIED: quantity and total',
      'an addition, VERIFIED: total',
    ]);
  });

  it('[F08] word for word: a change verified by command and by hand, a review, a decline and a withdrawal, on the bill and off it', () => {
    const quantity = questionOf('quantity');
    const discount = questionOf('discount');
    const price = questionOf('unitPrice');
    const total = questionOf('total');
    const one = line(SKU.coffee);
    const reduced = line(SKU.coffee, { discountPaise: DISCOUNT });
    const bill = view({ lines: [one] });
    const gone = view({ removed: [line(SKU.coffee, { quantity: 0 })] });
    const offer = view({ lines: [reduced] });
    /** The line off the bill, and instant coffee on it as another line. */
    const scanned = (changes: Partial<LineFacts> = {}): BasketFacts =>
      view({
        lines: [{ ...one, ...changes, lineId: lineIdOf(SKU.coffee, 2) }],
        removed: gone.removed,
        totalPaise: 24_000,
      });
    const again = scanned();
    const againReduced = scanned({ discountPaise: DISCOUNT });
    const uncounted = scanned({ quantity: 100 });
    const twice = 'Instant coffee was removed and added again.';
    const verified = (kind: LineRequestKind, origin: 'COMMAND' | 'MANUAL'): Request =>
      request('VERIFIED', { kind, origin });
    const reviewed = (kind: LineRequestKind): Request => request('REVIEWED_NO_CHANGE', { kind });
    const linePrice = questionOf('linePrice');
    const closed = 'Your request for two packets of instant coffee was closed.';
    const fresh = 'You can make a new request.';
    const added = (origin: 'COMMAND' | 'MANUAL'): Request =>
      additionRequest('VERIFIED', { quantity: 1, origin });
    const cases: readonly (readonly [Request | null, BasketView, string, readonly Question[]])[] = [
      [
        verified('setQuantity', 'COMMAND'),
        bill,
        'Your bill now shows one packet. Your current total is two hundred forty rupees.',
        [quantity, total],
      ],
      [
        verified('setQuantity', 'COMMAND'),
        { ...bill, pricesComplete: false },
        'Your bill now shows one packet.',
        [quantity],
      ],
      [
        verified('setQuantity', 'COMMAND'),
        { ...bill, discountsComplete: false },
        'Your bill now shows one packet.',
        [quantity],
      ],
      [verified('setQuantity', 'MANUAL'), bill, 'Your bill already shows one.', [quantity]],
      [
        verified('remove', 'COMMAND'),
        gone,
        'Instant coffee is no longer on your bill. Your current total is zero rupees.',
        [quantity, total],
      ],
      [
        verified('remove', 'MANUAL'),
        gone,
        'Instant coffee was already removed from your bill.',
        [quantity],
      ],
      [
        verified('discountReview', 'COMMAND'),
        offer,
        'Your bill now shows a discount of forty rupees on instant coffee. Your current total is two hundred rupees.',
        [discount, total],
      ],
      [
        verified('discountReview', 'MANUAL'),
        offer,
        'Your bill already shows a discount of forty rupees on instant coffee.',
        [discount],
      ],
      [verified('discountReview', 'COMMAND'), bill, 'The register confirmed your request.', []],
      [
        reviewed('discountReview'),
        bill,
        'The cashier reviewed your discount request for instant coffee. No discount was added.',
        [discount],
      ],
      [
        reviewed('discountReview'),
        offer,
        'The cashier reviewed your discount request for instant coffee. The bill shows a discount of forty rupees on instant coffee.',
        [discount],
      ],
      [
        reviewed('discountReview'),
        gone,
        'The cashier reviewed your discount request for instant coffee. Instant coffee is no longer on the bill.',
        [quantity],
      ],
      [
        reviewed('discountReview'),
        { ...bill, discountsComplete: false },
        'The cashier reviewed your discount request for instant coffee. No change was made.',
        [],
      ],
      [
        reviewed('priceReview'),
        bill,
        'The cashier reviewed the price of instant coffee and made no change. The unit price of instant coffee is two hundred forty rupees, for one packet.',
        [price],
      ],
      [
        reviewed('priceReview'),
        { ...bill, pricesComplete: false },
        'The cashier reviewed the price of instant coffee and made no change.',
        [],
      ],
      [
        reviewed('priceReview'),
        gone,
        'The cashier reviewed the price of instant coffee and made no change.',
        [],
      ],
      [
        request('DECLINED'),
        bill,
        'The cashier declined your request for instant coffee. One packet is on the register.',
        [quantity],
      ],
      [
        request('WITHDRAWN'),
        gone,
        'You withdrew your request for instant coffee. Instant coffee is no longer on the bill.',
        [quantity],
      ],
      // The item scanned again: its quantity is stated under the line of the request.
      ...(['setQuantity', 'remove'] as const).flatMap(
        (kind): (readonly [Request, BasketView, string, readonly Question[]])[] => [
          [
            verified(kind, 'COMMAND'),
            again,
            `${twice} One packet is on the register. Your current total is two hundred forty rupees.`,
            [quantity, total],
          ],
          [
            verified(kind, 'COMMAND'),
            { ...again, pricesComplete: false },
            `${twice} One packet is on the register.`,
            [quantity],
          ],
          [
            verified(kind, 'COMMAND'),
            { ...again, discountsComplete: false },
            `${twice} One packet is on the register.`,
            [quantity],
          ],
          [verified(kind, 'MANUAL'), again, `${twice} One packet is on the register.`, [quantity]],
          [
            verified(kind, 'COMMAND'),
            uncounted,
            `${twice} The quantity of instant coffee is unavailable right now. Your current total is two hundred forty rupees.`,
            [total],
          ],
          [
            verified(kind, 'MANUAL'),
            uncounted,
            `${twice} The quantity of instant coffee is unavailable right now.`,
            [],
          ],
        ],
      ),
      [
        request('DECLINED'),
        again,
        `The cashier declined your request for instant coffee. ${twice} One packet is on the register.`,
        [quantity],
      ],
      [
        request('WITHDRAWN'),
        again,
        `You withdrew your request for instant coffee. ${twice} One packet is on the register.`,
        [quantity],
      ],
      [
        request('DECLINED'),
        uncounted,
        `The cashier declined your request for instant coffee. ${twice} The quantity of instant coffee is unavailable right now.`,
        [],
      ],
      [
        reviewed('discountReview'),
        againReduced,
        `The cashier reviewed your discount request for instant coffee. ${twice} One packet is on the register.`,
        [quantity],
      ],
      [
        reviewed('discountReview'),
        { ...againReduced, discountsComplete: false },
        'The cashier reviewed your discount request for instant coffee. No change was made.',
        [],
      ],
      [
        verified('discountReview', 'COMMAND'),
        againReduced,
        'The register confirmed your request.',
        [],
      ],
      [
        reviewed('priceReview'),
        again,
        'The cashier reviewed the price of instant coffee and made no change.',
        [],
      ],
      [request('DECLINED'), view(), 'The cashier declined your request.', []],
      [null, bill, 'You have not sent a request on this call.', []],
      // A topic about a line, declined or withdrawn, says how that line stands, as the four kinds do.
      [
        topicRequest('DECLINED', { lineId: COFFEE }),
        bill,
        'The cashier declined your request for instant coffee. One packet is on the register.',
        [quantity],
      ],
      [
        topicRequest('WITHDRAWN', { lineId: COFFEE }),
        gone,
        'You withdrew your request for instant coffee. Instant coffee is no longer on the bill.',
        [quantity],
      ],
      [
        topicRequest('DECLINED', { lineId: COFFEE }),
        again,
        `The cashier declined your request for instant coffee. ${twice} One packet is on the register.`,
        [quantity],
      ],
      [
        topicRequest('WITHDRAWN', { lineId: COFFEE }),
        uncounted,
        `You withdrew your request for instant coffee. ${twice} The quantity of instant coffee is unavailable right now.`,
        [],
      ],
      [
        topicRequest('DECLINED', { lineId: COFFEE }),
        view(),
        'The cashier declined your request.',
        [],
      ],
      [
        topicRequest('REVIEWED_NO_CHANGE', { lineId: COFFEE }),
        bill,
        'The cashier marked your request as done.',
        [],
      ],
      // A topic alone is bound to no line, also with the item on the bill.
      [topicRequest('DECLINED'), bill, 'The cashier declined your request.', []],
      [topicRequest('WITHDRAWN'), bill, 'You withdrew your request.', []],
      // An addition is told with its item, and with nothing of the bill until the bill has settled it.
      [
        additionRequest('DECLINED'),
        bill,
        'The cashier declined your request for instant coffee.',
        [],
      ],
      [additionRequest('WITHDRAWN'), gone, 'You withdrew your request for instant coffee.', []],
      [
        added('COMMAND'),
        bill,
        'Your bill now shows one packet of instant coffee, two hundred forty rupees. Your current total is two hundred forty rupees.',
        [linePrice, total],
      ],
      [
        added('COMMAND'),
        offer,
        'Your bill now shows one packet of instant coffee, two hundred rupees, after a discount of forty rupees. Your current total is two hundred rupees.',
        [linePrice, total],
      ],
      [
        added('MANUAL'),
        bill,
        'Your bill already shows one packet of instant coffee, two hundred forty rupees. Your current total is two hundred forty rupees.',
        [linePrice, total],
      ],
      ...[{ pricesComplete: false }, { discountsComplete: false }].map(
        (incomplete): readonly [Request, BasketView, string, readonly Question[]] => [
          added('COMMAND'),
          { ...bill, ...incomplete },
          'Your bill now shows one packet of instant coffee, price unavailable.',
          [quantity],
        ],
      ),
      [
        additionRequest('VERIFIED', { quantity: 3 }),
        bill,
        'The register confirmed your request. Your bill shows one packet of instant coffee, two hundred forty rupees. Your current total is two hundred forty rupees.',
        [linePrice, total],
      ],
      [
        added('COMMAND'),
        gone,
        'The register confirmed your request. Instant coffee is no longer on the bill. Your current total is zero rupees.',
        [quantity, total],
      ],
      [
        added('MANUAL'),
        gone,
        'The register confirmed your request. Instant coffee is no longer on the bill. Your current total is zero rupees.',
        [quantity, total],
      ],
      [
        added('COMMAND'),
        again,
        `${twice} One packet is on the register. Your current total is two hundred forty rupees.`,
        [quantity, total],
      ],
      [added('COMMAND'), view(), 'The register confirmed your request.', []],
      [
        additionRequest('STALE'),
        bill,
        `${closed} Your bill shows one packet of instant coffee, two hundred forty rupees. ${fresh}`,
        [linePrice],
      ],
      [
        additionRequest('STALE'),
        { ...bill, pricesComplete: false },
        `${closed} Your bill shows one packet of instant coffee, price unavailable. ${fresh}`,
        [quantity],
      ],
      // The line that the item has now, whichever line closed the request.
      [
        additionRequest('STALE', { shown: null }),
        again,
        `${closed} Your bill shows one packet of instant coffee, two hundred forty rupees. ${fresh}`,
        [{ field: 'linePrice', lineId: lineIdOf(SKU.coffee, 2) }],
      ],
      [
        additionRequest('STALE', { shown: null }),
        gone,
        `${closed} Instant coffee is no longer on the bill. ${fresh}`,
        [quantity],
      ],
      [additionRequest('STALE'), view(), `${closed} ${fresh}`, []],
    ];
    for (const [each, bills, words, stated] of cases) {
      expect(requestStatusAnswer(each, bills)).toBe(words);
      expect(statedByStatus(each, bills), words).toEqual(stated);
    }
  });

  it('[F08] a discount review closed with no change states the same of the bill whether or not the store has an offer for the item: only the sentence that gives no fact differs', () => {
    const offered = 'The cashier reviewed the instant coffee offer.';
    const neutral = 'The cashier reviewed your discount request for instant coffee.';
    const withOffer = (bill: BasketFacts, hasOffer: boolean): BasketFacts => {
      const told = (each: LineFacts): LineFacts => ({ ...each, hasOffer });
      return { ...bill, lines: bill.lines.map(told), removed: bill.removed.map(told) };
    };
    let compared = 0;
    for (const each of requestsOf('discountReview', 'REVIEWED_NO_CHANGE')) {
      for (const [name, bill] of [...BILLS, ...OUT_OF_RANGE]) {
        const [known, unknown] = [withOffer(bill, true), withOffer(bill, false)];
        const words = requestStatusAnswer(each, known);
        const stated = givenBy(words).map(questionOf);
        expect(requestStatusAnswer(each, unknown), name).toBe(words.replace(offered, neutral));
        expect(statedByStatus(each, known), `${name}: ${words}`).toEqual(stated);
        expect(statedByStatus(each, unknown), `${name}: ${words}`).toEqual(stated);
        if (words.startsWith(offered)) compared += 1;
      }
    }
    expect(compared, 'bills that name the item').toBeGreaterThan(0);
  });

  it('[F08] word for word, a verified quantity request by the count asked for and the count now: the quantity whenever the words say how the line stands, the total where they give it, and nothing beside a confirmation alone', () => {
    const quantity = questionOf('quantity');
    const total = questionOf('total');
    const confirmed = 'The register confirmed your request.';
    const two = 'Two packets are on the register.';
    const gone = 'Instant coffee is no longer on the bill.';
    const sum = 'Your current total is nine hundred rupees.';
    const asked = (proposedQuantity: number, origin: 'COMMAND' | 'MANUAL'): Request =>
      request('VERIFIED', { proposedQuantity, expectedQuantity: 4, origin });
    /** The bill with this many packets on the line of the request, or with the line off it. */
    const shows = (count: number): BasketFacts => {
      const coffee = line(SKU.coffee, { quantity: count });
      const place = count === 0 ? { removed: [coffee] } : { lines: [coffee] };
      return view({ ...place, totalPaise: 90_000 });
    };
    /** The count asked for, the bill, the words by command, then by hand; each without the total. */
    const cases: readonly (readonly [number, number, string, string, readonly Question[]])[] = [
      [1, 2, `${confirmed} ${two}`, `${confirmed} ${two}`, [quantity]],
      [3, 2, `${confirmed} ${two}`, `${confirmed} ${two}`, [quantity]],
      [1, 0, `${confirmed} ${gone}`, `${confirmed} ${gone}`, [quantity]],
      [2, 2, 'Your bill now shows two packets.', 'Your bill already shows two.', [quantity]],
      [
        0,
        0,
        'Instant coffee is no longer on your bill.',
        'Instant coffee was already removed from your bill.',
        [quantity],
      ],
      [1, 100, confirmed, confirmed, []],
      [1, 2.5, confirmed, confirmed, []],
    ];
    for (const [wanted, count, byCommand, byHand, stated] of cases) {
      const bill = shows(count);
      const summed = stated.length > 0;
      const command = asked(wanted, 'COMMAND');
      expect(requestStatusAnswer(command, bill)).toBe(summed ? `${byCommand} ${sum}` : byCommand);
      expect(statedByStatus(command, bill), byCommand).toEqual(summed ? [...stated, total] : []);
      for (const incomplete of [{ pricesComplete: false }, { discountsComplete: false }]) {
        expect(requestStatusAnswer(command, { ...bill, ...incomplete })).toBe(byCommand);
        expect(statedByStatus(command, { ...bill, ...incomplete }), byCommand).toEqual(stated);
      }
      const hand = asked(wanted, 'MANUAL');
      expect(requestStatusAnswer(hand, bill)).toBe(byHand);
      expect(statedByStatus(hand, bill), byHand).toEqual(stated);
    }
  });

  it('[F08] with the line on the bill, a fact is stated exactly when changing it alone in the view changes the words', () => {
    const coffee = line(SKU.coffee, { quantity: 2, discountPaise: DISCOUNT });
    /** The bill with the line of coffee changed and nothing else: the total stays as it was. */
    const withCoffee = (bill: BasketFacts, changes: Partial<LineFacts>): BasketFacts => ({
      ...bill,
      lines: bill.lines.map((each) => (each.lineId === COFFEE ? { ...each, ...changes } : each)),
    });
    const CHANGED: readonly (readonly [Field, (bill: BasketFacts) => BasketFacts])[] = [
      ['quantity', (bill) => withCoffee(bill, { quantity: 5 })],
      ['discount', (bill) => withCoffee(bill, { discountPaise: DISCOUNT + 1_000 })],
      ['unitPrice', (bill) => withCoffee(bill, { unitPricePaise: coffee.unitPricePaise + 1_000 })],
      ['linePrice', (bill) => withCoffee(bill, { linePricePaise: coffee.linePricePaise + 1_000 })],
      ['total', (bill) => ({ ...bill, totalPaise: bill.totalPaise + 1_000 })],
    ];
    const found = new Set<Field>();
    for (const pricesComplete of [true, false]) {
      for (const discountsComplete of [true, false]) {
        const bill = view({ lines: [coffee, ...OTHERS], pricesComplete, discountsComplete });
        for (const status of REQUEST_STATUSES) {
          for (const each of everyIn(status).flatMap(([, requests]) => requests)) {
            const words = requestStatusAnswer(each, bill);
            const given = CHANGED.filter(
              ([, change]) => requestStatusAnswer(each, change(bill)) !== words,
            ).map(([field]) => field);
            for (const field of given) found.add(field);
            expect(statedByStatus(each, bill), words).toEqual(statedAlone(given).map(questionOf));
            // Only the words of an addition give the price of a whole line.
            expect(given.includes('linePrice') && !isAddition(each), words).toBe(false);
          }
        }
      }
    }
    expect([...found].sort()).toEqual(['discount', 'linePrice', 'quantity', 'total', 'unitPrice']);
  });

  it("[F08] with the line off the bill and its item scanned again, a fact is stated exactly when changing it alone changes the words: the new line's quantity, under the line of the request, and the total; never the new line's discount or price, but for an addition closed because of another number, whose words are about the new line", () => {
    const again = line(SKU.coffee, {
      quantity: 2,
      discountPaise: DISCOUNT,
      lineId: lineIdOf(SKU.coffee, 2),
    });
    const off = line(SKU.coffee, { quantity: 0 });
    /** The bill with the new line changed and nothing else: the total stays as it was. */
    const withAgain = (bill: BasketFacts, changes: Partial<LineFacts>): BasketFacts => ({
      ...bill,
      lines: bill.lines.map((each) =>
        each.lineId === again.lineId ? { ...each, ...changes } : each,
      ),
    });
    const CHANGED: readonly (readonly [Field, (bill: BasketFacts) => BasketFacts])[] = [
      ['quantity', (bill) => withAgain(bill, { quantity: 5 })],
      ['discount', (bill) => withAgain(bill, { discountPaise: DISCOUNT + 1_000 })],
      ['unitPrice', (bill) => withAgain(bill, { unitPricePaise: again.unitPricePaise + 1_000 })],
      ['linePrice', (bill) => withAgain(bill, { linePricePaise: again.linePricePaise + 1_000 })],
      ['total', (bill) => ({ ...bill, totalPaise: bill.totalPaise + 1_000 })],
    ];
    const found = new Set<Field>();
    const foundOfTheNewLine = new Set<Field>();
    let without = 0;
    // The line off the bill among the removed lines, and among the lines with a quantity of zero.
    for (const place of [
      { lines: [again, ...OTHERS], removed: [off] },
      { lines: [off, again, ...OTHERS] },
    ]) {
      for (const pricesComplete of [true, false]) {
        for (const discountsComplete of [true, false]) {
          const bill = view({ ...place, pricesComplete, discountsComplete });
          for (const status of REQUEST_STATUSES) {
            for (const each of everyIn(status).flatMap(([, requests]) => requests)) {
              const words = requestStatusAnswer(each, bill);
              const given = CHANGED.filter(
                ([, change]) => requestStatusAnswer(each, change(bill)) !== words,
              ).map(([field]) => field);
              const ofTheNewLine = lineToldOf(each, bill) === again.lineId;
              for (const field of given) (ofTheNewLine ? foundOfTheNewLine : found).add(field);
              if (given.length === 0) without += 1;
              expect(statedByStatus(each, bill), words).toEqual(
                factsOf(statedAlone(given), each, bill),
              );
            }
          }
        }
      }
    }
    expect([...found].sort()).toEqual(['quantity', 'total']);
    expect([...foundOfTheNewLine].sort()).toEqual(['discount', 'linePrice', 'quantity']);
    expect(without, 'statuses that state nothing').toBeGreaterThan(0);
  });

  it('[F08] an amount or a quantity out of range, which the words leave out, is not stated; the largest amount is', () => {
    const seen = new Set<string>();
    for (const status of REQUEST_STATUSES) {
      for (const each of everyIn(status).flatMap(([, requests]) => requests)) {
        for (const [name, bill] of OUT_OF_RANGE) {
          const words = requestStatusAnswer(each, bill);
          const given = givenBy(words);
          seen.add(given.join(' and '));
          expect(statedByStatus(each, bill), `${name}: ${words}`).toEqual(
            factsOf(given, each, bill),
          );
        }
      }
    }
    expect(seen.has('quantity'), 'a total left out').toBe(true);
    expect(seen.has('quantity and total')).toBe(true);
    expect(seen.has('linePrice and total')).toBe(true);
  });

  it('[F08] from a view that is not available, and with no request, nothing is stated, and the words give nothing', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const status of REQUEST_STATUSES) {
        for (const each of everyIn(status).flatMap(([, requests]) => requests)) {
          expect(statedByStatus(each, unavailable)).toEqual([]);
          expect(givenBy(requestStatusAnswer(each, unavailable))).toEqual([]);
        }
      }
    }
    for (const bill of [sampleView(), ...Object.values(UNAVAILABLE)]) {
      expect(statedByStatus(null, bill)).toEqual([]);
      expect(givenBy(requestStatusAnswer(null, bill))).toEqual([]);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The answers to questions
 * ------------------------------------------------------------------------------------------ */

describe('[F08] what an answer states', () => {
  const QUESTIONS: readonly Question[] = [
    ...(['quantity', 'size', 'unitPrice', 'linePrice', 'discount'] as const).map((field) => ({
      field,
      lineId: COFFEE,
    })),
    ...(['total', 'discount', 'repeats', 'changes'] as const).map((field) => ({ field })),
  ];

  it('[F08] answered from a view that is not available, whatever the reason, words state nothing: they say that the fact is unavailable', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const question of QUESTIONS) {
        expect(queryAnswer(unavailable, question)).toMatch(/unavailable right now, because /);
        expect(statedFrom(unavailable, question)).toEqual([]);
      }
      expect(statedFrom(unavailable, ...QUESTIONS)).toEqual([]);
    }
  });

  it('[F08] answered from a bill whose data is complete, words state the questions they answer, in order and as they were asked', () => {
    const bill = sampleView();
    for (const question of QUESTIONS) {
      expect(queryAnswer(bill, question)).not.toMatch(/unavailable/);
      expect(statedFrom(bill, question)).toEqual([question]);
    }
    expect(statedFrom(bill, ...QUESTIONS)).toEqual(QUESTIONS);
    expect(statedFrom(bill)).toEqual([]);
  });

  /* Every question, over every bill, against its own words. */

  /** A bill as it is, and with a history: every kind of change the answer about changes tells. */
  const withChanges = (bill: BasketFacts): readonly BasketFacts[] => {
    const one = line(SKU.coffee);
    const two = line(SKU.coffee, { quantity: 2 });
    const reduced = line(SKU.coffee, { quantity: 2, discountPaise: DISCOUNT });
    const none = line(SKU.coffee, { quantity: 0 });
    const histories: readonly (readonly LineChangeFacts[])[] = [
      [change(null, one)],
      [change(one, two), change(two, reduced), change(reduced, one)],
      [change(two, none), change(null, none), change(one, one)],
    ];
    return [bill, ...histories.map((changes) => ({ ...bill, changes }))];
  };

  const questionsAbout = (field: Field): readonly Question[] => [
    { field },
    { field, lineId: COFFEE },
  ];

  for (const field of FIELDS) {
    it(`[F08] ${field}, with a line and with none: stated exactly when the words give its answer, and the quantity of the line when they say only that it is off the bill, by what each sentence says`, () => {
      for (const question of questionsAbout(field)) {
        for (const [name, bill] of [...BILLS, ...OUT_OF_RANGE]) {
          for (const each of field === 'changes' ? withChanges(bill) : [bill]) {
            const words = queryAnswer(each, question);
            expect(statedFrom(each, question), `${name}: ${words}`).toEqual(
              answeredBy(question, words),
            );
          }
        }
      }
    });

    it(`[F08] ${field}, with a line and with none: stated exactly when changing the fact alone in the bill changes the words, and the quantity of a line off the bill, as putting it back does`, () => {
      const seen = { stated: 0, not: 0 };
      for (const question of questionsAbout(field)) {
        for (const [name, bill] of BILLS) {
          for (const each of field === 'changes' ? withChanges(bill) : [bill]) {
            const words = queryAnswer(each, question);
            const { fact, changed } = factChanged(each, question);
            const given = queryAnswer(changed, question) === words ? [] : [fact];
            seen[given.length === 0 ? 'not' : 'stated'] += 1;
            expect(statedFrom(each, question), `${name}: ${words}`).toEqual(given);
          }
        }
      }
      expect(seen.stated).toBeGreaterThan(0);
      // The latest changes, and whether an item is there twice, are said from any bill.
      expect(seen.not === 0).toBe(field === 'changes' || field === 'repeats');
    });
  }

  it('[F08] the price, the size and the discount of a line off the bill are in no answer about it: changing one changes no word', () => {
    const off = BILLS.filter(([name]) => /^off (?:the bill,|a bill left empty,)/.test(name));
    expect(off.length).toBeGreaterThan(0);
    for (const [, bill] of off) {
      for (const field of ['size', 'unitPrice', 'linePrice', 'discount'] as const) {
        const question: Question = { field, lineId: COFFEE };
        const removed = bill.removed.map((each) => altered(each, field));
        expect(queryAnswer({ ...bill, removed }, question)).toBe(
          'Instant coffee is no longer on the bill.',
        );
        expect(queryAnswer(bill, question)).toBe('Instant coffee is no longer on the bill.');
      }
    }
  });

  it('[F08] what is stated has the answer that was said: asked of the same bill, a stated question gives the same words, so that a correction compares like with like', () => {
    for (const question of FIELDS.flatMap(questionsAbout)) {
      for (const [name, bill] of [...BILLS, ...OUT_OF_RANGE]) {
        for (const each of withChanges(bill)) {
          const words = queryAnswer(each, question);
          for (const stated of statedFrom(each, question)) {
            expect(queryAnswer(each, stated), name).toBe(words);
          }
        }
      }
    }
  });

  it('[F08] several questions state what each does alone, in the order asked', () => {
    const all = FIELDS.flatMap(questionsAbout);
    for (const [, bill] of BILLS) {
      expect(statedFrom(bill, ...all)).toEqual(all.flatMap((each) => statedFrom(bill, each)));
    }
  });

  it('[F08] word for word: complete, incomplete, off the bill, scanned again, not in the view, and no line given', () => {
    const coffee = line(SKU.coffee, { quantity: 2, discountPaise: DISCOUNT });
    const bill = view({ lines: [coffee] });
    const noPrices = { ...bill, pricesComplete: false };
    const noDiscounts = { ...bill, discountsComplete: false };
    const gone = view({ removed: [line(SKU.coffee, { quantity: 0 })] });
    const again = { ...gone, lines: [{ ...coffee, lineId: lineIdOf(SKU.coffee, 2) }] };
    const changed = { changes: [change(line(SKU.coffee, { quantity: 2 }), coffee)] };
    const off = 'Instant coffee is no longer on the bill.';
    const twice = 'Instant coffee was removed and added again.';
    const of = (field: Field): Question => ({ field, lineId: COFFEE });
    const cases: readonly (readonly [BasketFacts, Question, string, readonly Question[]])[] = [
      [bill, TOTAL, 'Your current total is four hundred forty rupees.', [TOTAL]],
      [
        noPrices,
        TOTAL,
        'The total is unavailable, because the price information is incomplete.',
        [],
      ],
      [
        noDiscounts,
        TOTAL,
        'The total is unavailable, because the discount information is incomplete.',
        [],
      ],
      [gone, TOTAL, 'No items are on the bill. Your current total is zero rupees.', [TOTAL]],
      [gone, { field: 'repeats' }, 'No items are on the bill.', [{ field: 'repeats' }]],
      [
        { ...noDiscounts, ...changed },
        { field: 'changes' },
        'Here is the latest change. Instant coffee was updated.',
        [{ field: 'changes' }],
      ],
      [
        bill,
        { field: 'discount' },
        'Instant coffee has a discount of forty rupees.',
        [{ field: 'discount' }],
      ],
      [
        noDiscounts,
        { field: 'discount' },
        'Discounts are unavailable, because the discount information is incomplete.',
        [],
      ],
      [
        bill,
        of('linePrice'),
        'The line price of instant coffee is four hundred forty rupees, for two packets, after a discount of forty rupees.',
        [of('linePrice')],
      ],
      [
        noDiscounts,
        of('linePrice'),
        'The line price of instant coffee is unavailable, because the discount information is incomplete.',
        [],
      ],
      [
        noDiscounts,
        of('unitPrice'),
        'The unit price of instant coffee is two hundred forty rupees, for one packet.',
        [of('unitPrice')],
      ],
      [gone, of('quantity'), off, [of('quantity')]],
      [gone, of('unitPrice'), off, [of('quantity')]],
      [{ ...gone, pricesComplete: false }, of('unitPrice'), off, [of('quantity')]],
      [again, of('quantity'), `${twice} Two packets are on the register.`, [of('quantity')]],
      [
        { ...again, pricesComplete: false },
        of('unitPrice'),
        `${twice} The unit price of instant coffee is unavailable, because the price information is incomplete.`,
        [],
      ],
      [view(), of('unitPrice'), 'The item you asked about is not on the bill.', []],
      [bill, { field: 'unitPrice' }, 'Please say which item you mean.', []],
    ];
    for (const [each, question, words, stated] of cases) {
      expect(queryAnswer(each, question)).toBe(words);
      expect(statedFrom(each, question), words).toEqual(stated);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The answers to open questions
 * ------------------------------------------------------------------------------------------ */

/**
 * Which facts a sentence of an open answer gives: the field, and of what.
 * - `named`: the line on the bill of every item the sentence names. An item that is not on the bill
 *   has none, so what the store's list has of it is no fact of the bill;
 * - `before`: the same, of the item the sentence before names;
 * - `off`: the line of every item it names, which was taken off the bill;
 * - `every`, `discounted`: every line on the bill, or every line with a discount;
 * - `compared`: every line on the bill that the question means. Those the sentence does not name are
 *   not said, and it rests on them (`Question.unnamed`);
 * - `bill`: the bill as a whole.
 * With `rests`, the sentence says none of these values and rests on all of them: a count or a sum.
 */
type OfWhat = 'named' | 'before' | 'off' | 'every' | 'discounted' | 'compared' | 'bill';
type Given = readonly [Field, OfWhat, 'rests'?];

/** A sentence that starts with the name of an item of these bills or of the store's list. */
const ofItem = (rest: RegExp): RegExp =>
  new RegExp(
    `^(?:Instant coffee|Filter coffee|Rice|Bread|Tea|Sugar|Salt|Honey|Oats|Soap)${rest.source}`,
  );

/** Every sentence of an open answer, with the facts it gives, or null when it gives none. */
const OPEN_SAID: readonly (readonly [
  RegExp,
  Given | null | ((question: OpenQuestion, words: string) => Given | null),
])[] = [
  // One line, in a list and alone.
  [ofItem(/, (?!price |quantity )(?:[a-z]+ ){1,2}[a-z]+\.$/), ['quantity', 'named']],
  [ofItem(/, [a-z ]+, price unavailable\.$/), ['quantity', 'named']],
  [ofItem(/, (?:price|quantity|quantity and price) unavailable\.$/), null],
  [ofItem(/ is on your bill, [a-z ]+\.$/), ['quantity', 'named']],
  [/^(?!One item )[A-Z][a-z ]+ is on your bill\.$/, null],
  [/^How many is unavailable right now\.$/, null],
  [ON_REGISTER, ['quantity', 'before']],
  [/^[A-Z][a-z ]+ was removed and added again\.$/, null],
  [/^(?!No item )[A-Z][a-z ]+ was taken off your bill\.$/, ['quantity', 'off']],
  [/^[A-Z][a-z ]+ comes in an? .+\.$/, ['size', 'named']],
  [/^The unit price of [a-z ]+ is [a-z ]+, for one [a-z]+\.$/, ['unitPrice', 'named']],
  [/^The line price of [a-z ]+ is [a-z ]+, for [a-z ,]+\.$/, ['linePrice', 'named']],
  [
    ofItem(
      /, [a-z ]+ (?:rupees?|paise) for [a-z ]+(?:, (?:after a discount|before an offer) of [a-z ]+)?\.$/,
    ),
    // Which price it is was said once, before the list.
    ({ ask }) => [ask === 'unitPrice' ? 'unitPrice' : 'linePrice', 'named'],
  ],
  [
    ofItem(
      /, (?:[a-z]+ ){1,2}[a-z]+, [a-z ]+ (?:rupees?|paise)(?:, after a discount of [a-z ]+)?\.$/,
    ),
    ['linePrice', 'named'],
  ],
  [/^These are (?:the (?:unit|line) prices|on your bill)\.$/, null],
  // Discounts and offers.
  [/^[A-Z][a-z ]+ has a discount of [a-z ]+\.$/, ['discount', 'named']],
  [/^No item discount is listed for [a-z ]+\.$/, ['discount', 'named']],
  [/^No item discount is listed on your bill\.$/, ['discount', 'bill']],
  [
    /^[A-Z][a-z ]+ has an offer of [a-z ]+ off, which is not on your bill(?: yet)?\.$/,
    ['discount', 'named'],
  ],
  [/^[A-Z][a-z ]+ is at its full price on your bill\.$/, ['discount', 'named']],
  [
    /^The offer on [a-z ]+ is already on your bill, as a discount of [a-z ]+\.$/,
    ['discount', 'named'],
  ],
  [/^Every item on your bill is at its full price now\.$/, ['discount', 'every']],
  [/^Discounts take [a-z ]+ off your bill in all\.$/, ['discount', 'discounted', 'rests']],
  [/^Discounts take off [a-z ]+ in all\.$/, ['discount', 'discounted', 'rests']],
  [/^You can ask the cashier for (?:it|them)\.$/, null],
  [/^The store's (?:other )?offers cannot be checked right now\.$/, null],
  [/^The store's offer for it cannot be applied\.$/, null],
  // Counts, sums and comparisons.
  [/^One item is on your bill\.$/, null],
  [
    /^[A-Z][a-z ]+ different items are on your bill, (?:one of each|[a-z ]+ units in all)\.$/,
    ['quantity', 'every', 'rests'],
  ],
  [/^[A-Z][a-z ]+ different items are on your bill\.$/, null],
  [/^The number of units in all is unavailable right now\.$/, null],
  [/^[A-Z][a-z ]+ items? (?:was|were) taken off your bill, [a-z ,]+\.$/, ['quantity', 'off']],
  // Of the entries said with it, each of which gives its own fact.
  [
    /^One item on your bill has (?:a discount|an offer that is not on it yet|a quantity above one)\.$/,
    null,
  ],
  [
    /^[A-Z][a-z ]+ items on your bill have (?:a discount|an offer that is not on it yet|a quantity above one)\.$/,
    null,
  ],
  [/^That is [a-z ]+ (?:units in all|different items on your bill|item on your bill)\.$/, null],
  [
    /^[A-Z][a-z ,]+ cost [a-z ]+ together(?:, after discounts)?\.$/,
    ['linePrice', 'named', 'rests'],
  ],
  [/^What [a-z ,]+ cost together is unavailable right now\.$/, null],
  [
    /^(?:The|Of [a-z' ]+, the) (?:highest|lowest) line price (?:on your bill )?is [a-z ]+, for [a-z ,]+\.$/,
    ['linePrice', 'compared'],
  ],
  [
    /^(?:The|Of [a-z' ]+, the) (?:highest|lowest) unit price (?:on your bill )?is [a-z ]+, for [a-z ,]+\.$/,
    ['unitPrice', 'compared'],
  ],
  [/^The prices cannot be compared right now\.$/, null],
  [
    /^(?:Of [a-z' ]+, )?[A-Za-z][a-z ,]+ (?:has|have) the largest quantity(?: on your bill)?, [a-z ]+\.$/,
    ['quantity', 'compared'],
  ],
  // The whole bill. The total beside it says of an empty bill that it is empty.
  [
    /^No items are on the bill\.$/,
    (_question, words) => (words.includes('Your current total is') ? null : ['repeats', 'bill']),
  ],
  [/^Every item on the bill has a quantity of one\.$/, ['repeats', 'bill']],
  [/^Your current total is .+\.$/, ['total', 'bill']],
  // The two sentences after it give the discounts and the total that it is the sum of.
  [/^Before discounts, your bill comes to [a-z ]+\.$/, null],
  [/^The total before discounts is unavailable right now\.$/, null],
  // Asked what was taken off, a quantity that went down is told in the words of the latest changes.
  ...ANSWERS.changes.map(
    (pattern) =>
      [
        pattern,
        ({ ask }: OpenQuestion): Given =>
          ask === 'changes' ? ['changes', 'bill'] : ['quantity', 'named'],
      ] as const,
  ),
  // What the total would be. The bill is as it was.
  [/^With(?:out)? .+, your total would be [a-z ]+\.$/, null],
  [/^The bill has not changed\.$/, null],
  [/^The register already shows [a-z ]+\.$/, ['quantity', 'named']],
  [/^A quantity must be from zero to ninety-nine\.$/, null],
  [/^The checkout is closed, so the bill cannot change now\.$/, null],
  [/^I can't work that out right now\.$/, null],
  [/^I can't work that out, because the (?:price|discount) information is incomplete\.$/, null],
  // What is not on the bill, and what cannot be said.
  [/^(?!The store )[A-Z][a-z ]+ is not on your bill\.$/, null],
  [/^No item was taken off your bill (?:completely|since you connected)\.$/, null],
  [/^What was taken off your bill is back on it\.$/, null],
  [/^I can tell only the latest three changes\.$/, null],
  [/^Every item in the store's list is on your bill\.$/, null],
  [/^The store also has (?:one item that is|[a-z ]+ items that are) not on your bill\.$/, null],
  [/^The store has it in a \d+ k?g [a-z]+(?:, at .+)?\.$/, null],
  [/^The store has (?:no offer|an offer of [a-z ]+ off) for [a-z ]+\.$/, null],
  [/^The store's price is .+ for one .+\.$/, null],
  [/^The store's prices? cannot be checked right now\.$/, null],
  [/^One each of [a-z ,]+ costs [a-z ]+ at the store's prices(?:, without any offer)?\.$/, null],
  [ofItem(/, a \d+ k?g [a-z]+, .+\.$/), null],
  [/^I can't find (?:that item|one of those items) on your bill or in the store's list\.$/, null],
  [/^I'm not sure which item you mean\.$/, null],
  [/^Please ask about it by name\.$/, null],
  [/^I don't have that information\.$/, null],
  [/^I can tell you what is on your bill(?:, | and ).+\.$/, null],
  [
    /^[A-Z][a-z' ]+ (?:is|are) unavailable, because the (?:price|discount) information is incomplete\.$/,
    null,
  ],
  [
    /^(?:The (?:quantity|unit price|line price) of [a-z ]+ is|Item quantities are|The total is|Discount information (?:for [a-z ]+ )?is) unavailable right now\.$/,
    null,
  ],
];

describe('[F02] what the answer to an open question states', () => {
  const lineOn = (bill: BasketFacts, sku: string): LineFacts | undefined =>
    bill.lines.find((each) => each.item.sku === sku && each.quantity !== 0);

  /** The items the words name, in the order they name them. */
  function namedIn(bill: BasketFacts, words: string): readonly SpokenItem[] {
    const at = (each: SpokenItem): number =>
      words.toLowerCase().search(new RegExp(`\\b${each.spokenName}\\b`));
    return bill.catalog.filter((each) => at(each) >= 0).sort((a, b) => at(a) - at(b));
  }

  /** The lines on the bill that a question over several items is about. */
  function linesMeant(bill: BasketFacts, { of, items }: OpenQuestion): readonly LineFacts[] {
    const offer = (sku: string): number =>
      bill.store?.find(({ item: each }) => each.sku === sku)?.offerPaise ?? 0;
    return bill.lines.filter(({ item: { sku }, quantity, discountPaise }) => {
      if (quantity === 0) return false;
      if (of === 'named') return items.some((each) => each.sku === sku);
      if (of === 'discounted') return discountPaise !== 0;
      if (of === 'offered') return discountPaise === 0 && offer(sku) > 0;
      if (of === 'several') return quantity > 1;
      if (of === 'removed') return bill.removed.some((each) => each.item.sku === sku);
      return of === 'all';
    });
  }

  function lineFactsOf(
    bill: BasketFacts,
    question: OpenQuestion,
    what: OfWhat,
    sentence: string,
    before: string,
  ) {
    const removed = [...bill.removed, ...bill.lines.filter(({ quantity }) => quantity === 0)];
    const onBill = bill.lines.filter(({ quantity }) => quantity !== 0);
    switch (what) {
      case 'compared':
        return linesMeant(bill, question);
      case 'every':
        return onBill;
      case 'discounted':
        return onBill.filter(({ discountPaise }) => discountPaise !== 0);
      case 'off':
        return namedIn(bill, sentence).flatMap(({ sku }) =>
          removed.filter((each) => each.item.sku === sku),
        );
      default:
        return namedIn(bill, what === 'before' ? before : sentence).flatMap(
          ({ sku }) => lineOn(bill, sku) ?? [],
        );
    }
  }

  interface SaidSentence {
    readonly sentence: string;
    readonly gives: readonly Question[];
  }

  /** What each sentence of an answer gives. One that this file does not know fails the test. */
  function readIn(bill: BasketFacts, question: OpenQuestion, words: string): SaidSentence[] {
    const sentences = sentencesOf(words);
    return sentences.map((sentence, at) => {
      const [found, ...more] = OPEN_SAID.filter(([pattern]) => pattern.test(sentence));
      if (found === undefined || more.length > 0) {
        throw new Error(`not a sentence this test knows once: ${sentence}`);
      }
      const says = found[1];
      const given = typeof says === 'function' ? says(question, words) : says;
      if (given === null) return { sentence, gives: [] };
      const [field, what, rests] = given;
      if (what === 'bill') return { sentence, gives: [{ field }] };
      const lines = lineFactsOf(bill, question, what, sentence, sentences[at - 1] ?? '');
      const names = namedIn(bill, sentence).map(({ sku }) => sku);
      const gives = lines.map(({ lineId, item: { sku } }): Question => {
        const said = rests === undefined && (what !== 'compared' || names.includes(sku));
        return { field, lineId, ...(said ? {} : { unnamed: true }) };
      });
      return { sentence, gives };
    });
  }

  /** Each fact once. One that a sentence says is said, whatever else rests on it. */
  function once(questions: readonly Question[]): Question[] {
    const said = questions.filter(({ unnamed }) => unnamed === undefined);
    return [...said, ...questions].filter(
      ({ field, lineId }, at, all) =>
        all.findIndex((other) => other.field === field && other.lineId === lineId) === at,
    );
  }

  /** Every answer of every bill that can give facts, each part of a list by itself. */
  function forEveryAnswer(
    check: (bill: BasketFacts, question: OpenQuestion, from: number, words: string) => void,
  ): void {
    for (const bill of Object.values(OPEN_BILLS)) {
      if (!bill.available) continue;
      for (const question of everyOpenQuestion()) {
        if (question.ask === 'status') continue;
        let from: number | null = 0;
        while (from !== null) {
          const { text, next } = openAnswer(bill, question, null, from);
          check(bill, question, from, text);
          from = next;
        }
      }
    }
  }

  const about = (question: OpenQuestion, words: string): string =>
    `${JSON.stringify(question)}: ${words}`;

  it('[F02] every sentence of every open answer is one this test knows, by one pattern alone, and every pattern has a sentence', () => {
    const matches = new Map<string, number>();
    forEveryAnswer((_bill, _question, _from, words) => {
      for (const sentence of sentencesOf(words)) {
        if (matches.has(sentence)) continue;
        const known = OPEN_SAID.filter(([pattern]) => pattern.test(sentence)).length;
        matches.set(sentence, known);
      }
    });
    expect([...matches].filter(([, known]) => known !== 1)).toEqual([]);
    const unused = OPEN_SAID.filter(
      ([pattern]) => ![...matches.keys()].some((sentence) => pattern.test(sentence)),
    ).map(([pattern]) => String(pattern));
    // The changes this answer tells are held against every history above.
    const ofChanges = ANSWERS.changes.map(String);
    expect(unused.filter((pattern) => !ofChanges.includes(pattern))).toEqual([]);
  });

  it('[F02] every ask over every scope: exactly the facts its sentences give, each once and in their order; a list only those of the part that was said', () => {
    const seen = new Set<Field>();
    let parts = 0;
    let rested = 0;
    forEveryAnswer((bill, question, from, words) => {
      const given = once(readIn(bill, question, words).flatMap(({ gives }) => gives));
      const stated = statedByOpen(bill, question, from);
      const byKey = (all: readonly Question[]): string[] =>
        all
          .map(
            ({ field, lineId, unnamed }) =>
              `${field} ${lineId ?? ''}${unnamed === true ? ', not said' : ''}`,
          )
          .sort();
      expect(byKey(stated), about(question, words)).toEqual(byKey(given));
      if (stated.some(({ unnamed }) => unnamed === true)) rested += 1;
      // What the answer to the single question would not give either is never stated.
      expect(statedFrom(bill, ...stated), about(question, words)).toEqual(stated);
      for (const { field } of stated) seen.add(field);
      if (from > 0) parts += 1;
    });
    expect([...seen].sort()).toEqual([...FIELDS].sort());
    expect(parts, 'second parts of a list').toBeGreaterThan(5);
    expect(rested, 'answers that rest on what they do not say').toBeGreaterThan(20);
  });

  it('[F02] no amount and no count is said that is neither stated nor known to be none of the bill: a would-be total, the store’s list, or the total before the discounts beside both its parts', () => {
    const COUNTED =
      /\b([a-z]+(?: [a-z]+)?) (?:units|packets?|bags?|loaf|loaves|box|boxes|jars?|bars?|each)\b/g;
    const words = (paise: number): string => (isPaise(paise) ? amountInWords(paise) : '');
    const withSum = (values: readonly number[]): number[] => [
      ...values,
      values.reduce((sum, value) => sum + value, 0),
    ];
    let checked = 0;
    forEveryAnswer((bill, question, _from, text) => {
      for (const { sentence, gives } of readIn(bill, question, text)) {
        const amounts = [...sentence.matchAll(AMOUNT_SAID)].map(([amount]) => amount);
        const lines = gives.flatMap(({ field, lineId }) => {
          const found = bill.lines.find((each) => each.lineId === lineId);
          return found === undefined ? [] : [{ field, found }];
        });
        const valuesOf = (field: Field, value: (each: LineFacts) => number): number[] =>
          withSum(lines.filter((each) => each.field === field).map(({ found }) => value(found)));
        const offers = lines.map(
          ({ found }) =>
            bill.store?.find(({ item: { sku } }) => sku === found.item.sku)?.offerPaise ?? 0,
        );
        const total = gives.some(({ field }) => field === 'total') ? [bill.totalPaise] : [];
        const stated = [
          ...valuesOf('unitPrice', ({ unitPricePaise }) => unitPricePaise),
          ...valuesOf('linePrice', ({ linePricePaise }) => linePricePaise),
          ...valuesOf('linePrice', ({ discountPaise }) => discountPaise),
          ...valuesOf('discount', ({ discountPaise }) => discountPaise),
          ...(sentence.includes(' has an offer of ') ? offers : []),
          ...total,
        ].map(words);
        const offBill = namedIn(bill, sentence).some(({ sku }) => lineOn(bill, sku) === undefined);
        const notOfTheBill =
          / your total would be |^The store|^One each of |^Before discounts, /.test(sentence) ||
          offBill;
        for (const amount of amounts) {
          checked += 1;
          expect(stated.includes(amount) || notOfTheBill, about(question, sentence)).toBe(true);
        }
        if (notOfTheBill || sentence.includes('unavailable')) continue;
        // What a quantity was before it went down is known from the change that is told.
        const written = sentence.includes(' changed from ')
          ? bill.changes.flatMap(({ before, after }) => [before?.quantity ?? 0, after.quantity])
          : [];
        const counts = [
          ...written,
          ...valuesOf('quantity', ({ quantity }) => quantity),
          ...valuesOf('linePrice', ({ quantity }) => quantity),
          ...(gives.some(({ field }) => field === 'unitPrice') ? [1] : []),
        ].map((count) => sumInWords(count) ?? '');
        for (const [, count = ''] of sentence
          .replace('one of each', 'one each')
          .matchAll(COUNTED)) {
          // The sentence that closes a list counts what its entries have stated.
          if (/^(?:That is|One item)/.test(sentence)) continue;
          const last = count.split(' ').at(-1) ?? '';
          checked += 1;
          expect(
            counts.includes(count) || counts.includes(last) || /comes in/.test(sentence),
            about(question, sentence),
          ).toBe(true);
        }
      }
    });
    expect(checked).toBeGreaterThan(1_000);
  });

  it('[F02] what is stated is in the words: changing one stated fact alone in the bill changes them', () => {
    /**
     * The bill with one fact changed; an item that was taken off is put back. A price that was
     * compared becomes the one the answer names: the highest, or the lowest.
     */
    const changing = (bill: BasketFacts, fact: Question, { ask }: OpenQuestion): BasketFacts => {
      const { field, lineId } = fact;
      const extreme = ask === 'dearest' ? 1_000_000 : ask === 'cheapest' ? 1 : null;
      const changedLine = (each: LineFacts): LineFacts => {
        if (extreme === null) return altered(each, field);
        if (field === 'linePrice') return { ...each, linePricePaise: extreme };
        return field === 'unitPrice' ? { ...each, unitPricePaise: extreme } : altered(each, field);
      };
      if (lineId === undefined) return factChanged(bill, fact).changed;
      const off = bill.removed.find((each) => each.lineId === lineId);
      if (off !== undefined) {
        const lines = [...bill.lines, altered(off, 'quantity')];
        return { ...bill, lines, removed: bill.removed.filter((each) => each !== off) };
      }
      const lines = bill.lines.map((each) => (each.lineId === lineId ? changedLine(each) : each));
      return { ...bill, lines };
    };
    let compared = 0;
    forEveryAnswer((bill, question, from, words) => {
      for (const fact of statedByOpen(bill, question, from)) {
        compared += 1;
        const { text } = openAnswer(changing(bill, fact, question), question, null, from);
        expect(text, `${about(question, words)} ${JSON.stringify(fact)}`).not.toBe(words);
      }
    });
    expect(compared).toBeGreaterThan(1_000);
  });

  it('[F02] what the total would be is never stated: beside it only the total now, and why an item changes nothing', () => {
    let would = 0;
    forEveryAnswer((bill, question, from, words) => {
      if (!words.includes(' would be ')) return;
      would += 1;
      const stated = statedByOpen(bill, question, from);
      expect(stated.at(-1), about(question, words)).toEqual(TOTAL);
      const others = stated.slice(0, -1).map(({ field }) => field);
      expect(others.every((field) => field === 'quantity' || field === 'discount')).toBe(true);
      // Beside what was taken off, a quantity that went down is told too, and stated.
      const lowered =
        question.of === 'removed' && words.includes(' changed from ')
          ? [questionOf('quantity')]
          : [];
      if (question.of !== 'named') expect(stated).toEqual([...lowered, TOTAL]);
    });
    expect(would).toBeGreaterThan(50);
  });

  it('[F02] the total and the latest changes state what their single questions do, on every bill; the status states nothing here, as it needs the request', () => {
    for (const bill of Object.values(OPEN_BILLS)) {
      for (const of of QUESTION_SCOPES) {
        for (const field of ['total', 'changes'] as const) {
          const question: OpenQuestion = { ask: field, of, items: [], number: 0 };
          expect(statedByOpen(bill, question)).toEqual(statedFrom(bill, { field }));
        }
        expect(statedByOpen(bill, { ask: 'status', of, items: [], number: 0 })).toEqual([]);
      }
    }
  });

  it('[F02] from a view that is not available, and for a question that is none, nothing is stated', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const question of everyOpenQuestion()) {
        expect(statedByOpen(unavailable, question)).toEqual([]);
      }
    }
    const none = null as unknown as OpenQuestion;
    expect(openAnswer(sampleView(), none, null).text).toBe('I cannot answer that right now.');
    expect(statedByOpen(sampleView(), none)).toEqual([]);
  });

  it('[F02] word for word: the bill read out in two parts, the offer that waits, a total that would be, an item taken off, and one that is not on the bill', () => {
    const of = (field: Field, sku: string): Question => ({ field, lineId: lineIdOf(sku) });
    const ask = (
      each: OpenQuestion['ask'],
      scope: OpenQuestion['of'],
      ...skus: readonly string[]
    ): OpenQuestion => ({ ask: each, of: scope, items: skus.map(keyOf), number: 0 });
    const nine = OPEN_BILLS['nine lines'];
    const read = nine.lines.map(({ lineId }): Question => ({ field: 'linePrice', lineId }));
    expect(statedByOpen(nine, ask('line', 'all'))).toEqual(read.slice(0, 6));
    expect(statedByOpen(nine, ask('line', 'all'), 6)).toEqual([...read.slice(6), TOTAL]);
    const sample = sampleView();
    expect(statedByOpen(sample, ask('discount', 'all'))).toEqual([of('discount', SKU.rice)]);
    const both = OPEN_BILLS['a discount on the bread, the rice offer waiting'];
    for (const scope of ['all', 'discounted'] as const) {
      expect(statedByOpen(both, ask('discount', scope)), scope).toEqual([
        of('discount', SKU.bread),
        of('discount', SKU.rice),
      ]);
    }
    expect(statedByOpen(both, ask('itemCount', 'discounted'))).toEqual([of('discount', SKU.bread)]);
    expect(statedByOpen(sample, ask('totalIfRemoved', 'named', SKU.bread))).toEqual([TOTAL]);
    expect(statedByOpen(sample, ask('unitPrice', 'named', SKU.filterCoffee))).toEqual([]);
    // A comparison rests on every line it compared, and says the value of the one it names.
    const everyLine = (field: Field, ...named: readonly string[]): Question[] =>
      [SKU.coffee, SKU.rice, SKU.bread, SKU.tea].map((sku) =>
        named.includes(sku) ? of(field, sku) : { ...of(field, sku), unnamed: true },
      );
    expect(statedByOpen(sample, ask('dearest', 'all'))).toEqual(everyLine('linePrice', SKU.coffee));
    expect(statedByOpen(sample, ask('cheapest', 'all'))).toEqual(everyLine('linePrice', SKU.bread));
    expect(statedByOpen(sample, ask('mostUnits', 'all'))).toEqual(
      everyLine('quantity', SKU.coffee),
    );
    // A count and a sum name the lines and say the value of none.
    expect(statedByOpen(sample, ask('unitCount', 'all'))).toEqual(everyLine('quantity'));
    expect(statedByOpen(sample, ask('sum', 'named', SKU.coffee, SKU.tea))).toEqual([
      { ...of('linePrice', SKU.coffee), unnamed: true },
      { ...of('linePrice', SKU.tea), unnamed: true },
    ]);
    expect(
      statedByOpen(sample, ask('dearest', 'named', SKU.rice, SKU.tea, SKU.filterCoffee)),
    ).toEqual([of('unitPrice', SKU.rice), { ...of('unitPrice', SKU.tea), unnamed: true }]);
    expect(
      statedByOpen(OPEN_BILLS['one coffee of two and the bread taken off'], ask('line', 'removed')),
    ).toEqual([of('quantity', SKU.bread), of('quantity', SKU.coffee)]);
    expect(statedByOpen(OPEN_BILLS['bread removed'], ask('onBill', 'named', SKU.bread))).toEqual([
      of('quantity', SKU.bread),
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The review total
 * ------------------------------------------------------------------------------------------ */

describe('[F08] what the review total states', () => {
  const ANNOUNCEMENTS = ['basketReady', 'reviewWithdrawn'] as const;
  /** The one line of an announcement, as a call queues it. */
  const lineOf = (kind: (typeof ANNOUNCEMENTS)[number]) => {
    // The dialog reads no facade for these two: the view comes with the rendering.
    const dialog = createOutcomesDialog({} as DialogDeps);
    const [only, ...more] = dialog.heard({ kind }).lines;
    if (only === undefined || more.length > 0) throw new Error('expected one line');
    return only;
  };
  /** What a sentence beside the total says: the state of the basket, and how to hear it again. */
  const BESIDE: readonly RegExp[] = [
    /^Your basket is (?:marked ready for checkout|no longer marked ready)\.$/,
    /^Your basket was marked ready for checkout\.$/,
    /^Your basket changed after it was marked ready, so the earlier review total no longer stands\.$/,
    /^Press 7 to hear it again\.$/,
    /^Say repeat to hear it again\.$/,
  ];
  /** Whether the last sentence may be said, and whether speech is paused as the line is sent. */
  const WAYS = [true, false].flatMap((keyed) => [true, false].map((paused) => ({ keyed, paused })));

  for (const kind of ANNOUNCEMENTS) {
    it(`[F08] ${kind}: the total, exactly when the words give it, by what each sentence says and as changing the total alone changes them; nothing before it is worded`, () => {
      const seen = { stated: 0, not: 0 };
      for (const [name, bill] of [...BILLS, ...OUT_OF_RANGE]) {
        for (const { keyed, paused } of WAYS) {
          const said = lineOf(kind);
          expect(said.states?.()).toEqual([]);
          const words = said.render(keyed, () => bill, paused);
          const total = sentencesOf(words).filter((each) => !BESIDE.some((of) => of.test(each)));
          const given = answeredBy(TOTAL, total.join(' '));
          expect(said.states?.(), `${name}: ${words}`).toEqual(given);
          seen[given.length === 0 ? 'not' : 'stated'] += 1;
          if (!isPaise(bill.totalPaise + 1_000)) continue;
          if (!isPaise(bill.totalPaise)) continue;
          const other = { ...bill, totalPaise: bill.totalPaise + 1_000 };
          expect(lineOf(kind).render(keyed, () => other, paused) !== words).toBe(given.length > 0);
        }
      }
      expect(Math.min(seen.stated, seen.not)).toBeGreaterThan(0);
    });

    it(`[F08] ${kind}: nothing from a view that is not available; worded again from one that is, the total, and from one that is not again, nothing`, () => {
      const said = lineOf(kind);
      const ready = sampleView({ state: 'READY' });
      for (const unavailable of Object.values(UNAVAILABLE)) {
        for (const paused of [true, false]) {
          expect(said.render(true, () => unavailable, paused)).toMatch(
            /unavailable right now, because /,
          );
          expect(said.states?.()).toEqual([]);
          expect(said.render(true, () => ready, paused)).toContain(
            'one thousand one hundred forty rupees',
          );
          expect(said.states?.()).toEqual([TOTAL]);
        }
      }
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * Refusals, alerts and the item line of the keypad menu
 * ------------------------------------------------------------------------------------------ */

/** Sentences of a line, each with the fact of the bill it gives, or null when it gives none. */
type Sentences = readonly (readonly [RegExp, Field | null])[];

/** The facts the words give, in their order. A sentence that is not listed once fails the test. */
function factsIn(words: string, sentences: Sentences): Field[] {
  if (words === '') return [];
  return sentencesOf(words).flatMap((sentence) => {
    const [found, ...more] = sentences.filter(([pattern]) => pattern.test(sentence));
    expect(more, `a sentence listed once: ${sentence}`).toEqual([]);
    if (found === undefined) throw new Error(`a sentence this test does not know: ${sentence}`);
    return found[1] === null ? [] : [found[1]];
  });
}

/** Every sentence of a refusal, and of what may follow it while a request for tea waits. */
const REFUSED: Sentences = [
  [/^The bill shows [a-z ]+ of [a-z ]+\.$/, 'quantity'],
  [/^Nothing was sent\.$/, null],
  [/^I can't help with that\.$/, null],
  [/^Press 0 for help\.$/, null],
  [/^Say help to hear what you can ask\.$/, null],
  [/^I can tell you what is on your bill, the prices and the discounts, and [a-z ]+\.$/, null],
  [/^Say help for examples\.$/, null],
  [/^Please say it again in fewer words\.$/, null],
  [/^Press the hash key for the keypad menu, or 0 for help\.$/, null],
  // A fact, and one no question can ask about: the bill has no line of that item.
  [/^(?:Instant coffee|Filter coffee|Rice) is not on the bill\.$/, null],
  [/^A quantity must be from zero to ninety-nine\.$/, null],
  [/^I cannot check the bill right now\.$/, null],
  [/^I could not use all of what you said\.$/, null],
  [/^I did not take that as a request\.$/, null],
  [/^All right\.$/, null],
  [/^You can ask the cashier to check a price, but not to set one\.$/, null],
  [/^A request is already open\.$/, null],
  [/^Press 6 for its status\.$/, null],
  [/^This call is not connected to a checkout\.$/, null],
  [/^The checkout is closed\.$/, null],
  [/^Your request for tea is still waiting\.$/, null],
  [/^Press 1 to send it, 2 to cancel, or 7 to hear it again\.$/, null],
];

/** Every sentence of an alert about one line. */
const ALERTED: Sentences = [
  [ON_REGISTER, 'quantity'],
  [OFF_THE_BILL, 'quantity'],
  [/^[A-Z][a-z ]+ now has a discount of [a-z ,-]+\.$/, 'discount'],
  [/^[A-Z][a-z ]+ no longer has a discount\.$/, 'discount'],
  [/^[A-Z][a-z ]+ was updated\.$/, null],
  [/^The discount on [a-z ]+ changed\.$/, null],
  [/^I have stopped following it\.$/, null],
  // The item scanned again as another line: no later change makes it untrue.
  [/^[A-Z][a-z ]+ was removed and added again\.$/, null],
];

/** Every sentence of the first item line of a keypad menu. */
const OFFERED: Sentences = [
  [/^Instant coffee, [a-z ]+\.$/, 'quantity'],
  [/^Instant coffee\.$/, null],
  [/^Keypad menu\.$/, null],
  [/^Press 1 to choose it, 2 for the next item, or 0 to leave the menu\.$/, null],
];

/** Every sentence of the item line that starts the list again after an item left the bill. */
const OFFERED_AGAIN: Sentences = [
  ...OFFERED,
  // About the item the menu stood on, which the line does not name: it states nothing.
  [/^That item (?:is no longer on the bill|was removed and added again)\.$/, null],
  [/^Back to the first item\.$/, null],
];

/** A line worded from a bill: its words, and what it says they state. */
type Worded = (bill: BasketView) => {
  readonly words: string;
  readonly states: readonly Question[];
};

/** The line a dialog queued last, worded from any bill, as the call words it when it is sent. */
function lastQueued(h: CallHarness): Worded {
  const queued = h.queued.at(-1);
  if (queued === undefined) throw new Error('expected a line queued');
  const read = vi.spyOn(h.facades.query, 'view');
  return (bill) => {
    read.mockReturnValue(bill);
    const words = queued.render();
    return { words, states: queued.states?.() ?? [] };
  };
}

/** Each fact of these that, changed alone in one line on the bill, changes the words. */
function changing(bill: BasketFacts, worded: Worded, ...fields: readonly Field[]): Question[] {
  const { words } = worded(bill);
  return fields.flatMap((field) =>
    bill.lines
      .filter((each) => {
        const lines = bill.lines.map((other) => (other === each ? altered(other, field) : other));
        return worded({ ...bill, lines }).words !== words;
      })
      .map(({ lineId }) => ({ field, lineId })),
  );
}

/** The bill with the line of instant coffee known by this ID. */
function withCoffeeAs(bill: BasketFacts, lineId: LineId): BasketFacts {
  const known = (each: LineFacts): LineFacts =>
    each.lineId === COFFEE ? { ...each, lineId } : each;
  return { ...bill, lines: bill.lines.map(known), removed: bill.removed.map(known) };
}

/** Bills with two lines that "coffee" could be, so that the line stated can be the wrong one. */
const TWO_KINDS: readonly (readonly [string, BasketFacts])[] = [
  [
    'instant and filter coffee',
    view({ lines: [line(SKU.filterCoffee, { quantity: 4 }), line(SKU.coffee, { quantity: 2 })] }),
  ],
  [
    'two lines of instant coffee',
    view({
      lines: [
        line(SKU.tea),
        line(SKU.coffee, { quantity: 2 }),
        line(SKU.coffee, { quantity: 3, lineId: lineIdOf(SKU.coffee, 2) }),
      ],
    }),
  ],
];

describe('[F08] what a refusal states', () => {
  /** The forms a refusal has: a first failure, a later one, and one while a request waits. */
  const FORMS: readonly FailureForm[] = ['first', 'later', 'waiting'];

  const CAN_DO =
    'I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change.';

  /** Every way a refusal is worded: the resolver's three, and the draft dialog's, for each reason. */
  const REFUSALS: readonly {
    readonly reason: ResolveRefusal | DraftRefusal;
    readonly words: (bill: BasketView, of: SpokenItem | null, form: FailureForm) => string;
  }[] = [
    ...RESOLVE_REFUSALS.flatMap((reason) => [
      {
        reason,
        words: (bill: BasketView, of: SpokenItem | null, form: FailureForm) =>
          refusalText(bill, reason, of, form),
      },
      {
        // As the call words it with nothing waiting: with what it can do now.
        reason,
        words: (bill: BasketView, of: SpokenItem | null, form: FailureForm) =>
          refusalText(bill, reason, of, form, CAN_DO),
      },
      {
        reason,
        words: (bill: BasketView, of: SpokenItem | null, form: FailureForm) =>
          resolutionText(bill, { kind: 'refuse', reason, item: of }, form) ?? '',
      },
    ]),
    ...DRAFT_REFUSALS.map((reason) => ({
      reason,
      words: (bill: BasketView, of: SpokenItem | null) => draftRefusalText(bill, reason, of),
    })),
  ];
  const ITEMS: readonly (SpokenItem | null)[] = [item(SKU.coffee), item(SKU.filterCoffee), null];

  it('[F08] for every reason, however it is worded, in each form and with a request waiting or none: the quantity of the line shown exactly when the words say what the bill shows, and nothing otherwise', () => {
    const seen = { stated: 0, not: 0 };
    const bills = [...BILLS, ...OUT_OF_RANGE, ...TWO_KINDS];
    for (const { reason, words } of REFUSALS) {
      for (const of of ITEMS) {
        for (const form of FORMS) {
          for (const [name, bill] of bills) {
            const said = words(bill, of, form);
            // The first line of that item on the bill is the one the words are about.
            const shown = bill.lines.find((each) => said.includes(` of ${each.item.spokenName}.`));
            const given = factsIn(said, REFUSED).map((field) => ({ field, lineId: shown?.lineId }));
            expect(statedByRefusal(bill, reason, of), `${name}: ${said}`).toEqual(given);
            seen[given.length === 0 ? 'not' : 'stated'] += 1;
          }
        }
      }
    }
    expect(Math.min(seen.stated, seen.not)).toBeGreaterThan(0);
  });

  it('[F08] for every reason: the quantity of a line exactly when changing that quantity alone changes the words', () => {
    const found = new Set<string>();
    for (const { reason, words } of REFUSALS) {
      for (const of of ITEMS) {
        for (const [name, bill] of [...BILLS, ...TWO_KINDS]) {
          const given = changing(
            bill,
            (each) => ({ words: words(each, of, 'later'), states: [] }),
            'quantity',
          );
          expect(statedByRefusal(bill, reason, of), `${name}: ${reason}`).toEqual(given);
          if (given.length > 0) found.add(reason);
        }
      }
    }
    expect([...found]).toEqual(['noChange']);
  });

  it('[F08] from a view that is not available, nothing, whatever the reason: the words give nothing', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const { reason, words } of REFUSALS) {
        for (const of of ITEMS) {
          for (const form of FORMS) {
            expect(factsIn(words(unavailable, of, form), REFUSED)).toEqual([]);
          }
          expect(statedByRefusal(unavailable, reason, of), reason).toEqual([]);
        }
      }
    }
  });

  it('[F08] word for word: shown, scanned again as another line, off the bill, a quantity that cannot be said, and what is not the quantity', () => {
    const coffee = line(SKU.coffee, { quantity: 2 });
    const gone = view({ lines: OTHERS, removed: [line(SKU.coffee, { quantity: 0 })] });
    const again = lineIdOf(SKU.coffee, 2);
    const cases: readonly (readonly [
      BasketView,
      ResolveRefusal,
      string,
      string,
      readonly Question[],
    ])[] = [
      [
        sampleView(),
        'noChange',
        SKU.coffee,
        'Nothing was sent. The bill shows two packets of instant coffee.',
        [{ field: 'quantity', lineId: COFFEE }],
      ],
      [
        { ...gone, lines: [...OTHERS, line(SKU.coffee, { lineId: again })] },
        'noChange',
        SKU.coffee,
        'Nothing was sent. The bill shows one packet of instant coffee.',
        [{ field: 'quantity', lineId: again }],
      ],
      [
        view({ lines: [coffee, line(SKU.filterCoffee, { quantity: 99 })] }),
        'noChange',
        SKU.filterCoffee,
        'Nothing was sent. The bill shows ninety nine packets of filter coffee.',
        [{ field: 'quantity', lineId: lineIdOf(SKU.filterCoffee) }],
      ],
      [gone, 'noChange', SKU.coffee, 'Nothing was sent.', []],
      [
        view({ lines: [{ ...coffee, quantity: 100 }] }),
        'noChange',
        SKU.coffee,
        'Nothing was sent.',
        [],
      ],
      [UNAVAILABLE.stale, 'noChange', SKU.coffee, 'Nothing was sent.', []],
      [sampleView(), 'notOnBill', SKU.filterCoffee, 'Filter coffee is not on the bill.', []],
      [sampleView(), 'notOnBill', SKU.coffee, 'Nothing was sent.', []],
      [
        sampleView(),
        'quantityOutOfRange',
        SKU.coffee,
        'A quantity must be from zero to ninety-nine. Nothing was sent.',
        [],
      ],
    ];
    for (const [bill, reason, sku, words, stated] of cases) {
      expect(refusalText(bill, reason, item(sku))).toBe(words);
      expect(statedByRefusal(bill, reason, item(sku)), words).toEqual(stated);
    }
  });

  it('[F08] the line the draft dialog queues states the same, from the bill it was last worded from; nothing before it is worded', () => {
    const h = callHarness();
    const { lineId } = h.line(SKU.coffee);
    const proposal = { kind: 'setQuantity', quantity: 2 } as const;
    const made = createDraftDialog(h.deps).propose({ lineId, proposal }, h.session);
    expect(made).toEqual({ ok: false, error: 'noChange' });
    expect(h.queued.at(-1)?.states?.()).toEqual([]);
    const worded = lastQueued(h);
    for (const [name, bill] of [...BILLS, ...OUT_OF_RANGE, ...TWO_KINDS]) {
      const { words, states } = worded(bill);
      const shown = bill.lines.find((each) => each.item.sku === SKU.coffee)?.lineId;
      const given = factsIn(words, REFUSED).map((field) => ({ field, lineId: shown }));
      expect(states, `${name}: ${words}`).toEqual(given);
    }
    for (const unavailable of Object.values(UNAVAILABLE)) {
      expect(worded(unavailable)).toEqual({ words: 'Nothing was sent.', states: [] });
    }
  });
});

describe('[F08] what an alert states', () => {
  const ALERTS: readonly {
    readonly about: string;
    /** What can be in its words. */
    readonly fields: readonly Field[];
    readonly heard: (h: CallHarness, alerts: AlertsDialog) => void;
  }[] = [
    {
      about: 'an item scanned again',
      fields: ['quantity'],
      heard(h, alerts) {
        alerts.set({ repeats: true }, h.session);
        h.facades.register.scan(SKU.coffee);
      },
    },
    {
      about: 'a discount',
      fields: ['discount'],
      heard(h, alerts) {
        alerts.set({ discounts: true }, h.session);
        h.facades.register.setDiscount(SKU.coffee, DISCOUNT);
      },
    },
    {
      about: 'an item scanned again, then its discount, before the first is said',
      fields: ['quantity', 'discount'],
      heard(h, alerts) {
        alerts.set({ repeats: true, discounts: true }, h.session);
        h.facades.register.scan(SKU.coffee);
        h.facades.register.setDiscount(SKU.coffee, DISCOUNT);
      },
    },
    {
      about: 'the item followed, taken off the bill',
      fields: ['quantity'],
      heard(h, alerts) {
        alerts.watch(h.line(SKU.coffee).lineId, h.session);
        h.facades.register.setQuantity(SKU.coffee, 0);
      },
    },
  ];

  /** The alert as a call queues it, and the line it is about. */
  function alertAbout({ heard }: (typeof ALERTS)[number]): {
    readonly worded: Worded;
    readonly lineId: LineId;
  } {
    const h = callHarness();
    const { lineId } = h.line(SKU.coffee);
    const alerts = createAlertsDialog(h.deps);
    alerts.start(h.session);
    heard(h, alerts);
    const queued = h.queued.at(-1);
    expect(queued?.priority).toBe('alert');
    expect(queued?.states?.(), 'before it is worded').toEqual([]);
    return { worded: lastQueued(h), lineId };
  }

  const [, , both] = ALERTS;

  for (const alert of ALERTS) {
    it(`[F08] ${alert.about}: the quantity when the words say it or that the item is off the bill, the discount when they say it, and nothing for "was updated" or "changed"`, () => {
      const { worded, lineId } = alertAbout(alert);
      const seen = new Set<string>();
      for (const [name, made] of [...BILLS, ...OUT_OF_RANGE]) {
        const { words, states } = worded(withCoffeeAs(made, lineId));
        const given = factsIn(words, ALERTED).map((field) => ({ field, lineId }));
        expect(states, `${name}: ${words}`).toEqual(given);
        seen.add(given.map(({ field }) => field).join(' and '));
      }
      // Off the bill, every alert tells that alone, which is the quantity.
      const all = alert.fields.join(' and ');
      expect([...seen].sort()).toEqual([...new Set(['', 'quantity', ...alert.fields, all])].sort());
    });

    it(`[F08] ${alert.about}: a fact exactly when changing it alone changes the words, and the quantity of a line off the bill, as putting it back does`, () => {
      const { worded, lineId } = alertAbout(alert);
      for (const [name, made] of BILLS) {
        const bill = withCoffeeAs(made, lineId);
        const { words, states } = worded(bill);
        const back = bill.removed.map((each) => altered(each, 'quantity'));
        const putBack = { ...bill, lines: [...bill.lines, ...back], removed: [] };
        // Its item scanned again: the fact is the new line's, stated under the line of the alert.
        const again =
          back.length > 0
            ? bill.lines.find((each) => each.item.sku === SKU.coffee && each.quantity > 0)?.lineId
            : undefined;
        const given = changing(bill, worded, 'quantity', 'discount').map((each) =>
          again !== undefined && each.lineId === again ? { ...each, lineId } : each,
        );
        if (back.length > 0 && again === undefined && worded(putBack).words !== words) {
          given.push({ field: 'quantity', lineId });
        }
        expect(states, `${name}: ${words}`).toEqual(given);
      }
    });

    it(`[F08] ${alert.about}: from a view that is not available there are no words, and nothing is stated`, () => {
      const { worded } = alertAbout(alert);
      for (const unavailable of Object.values(UNAVAILABLE)) {
        expect(worded(unavailable)).toEqual({ words: '', states: [] });
      }
    });
  }

  it('[F08] word for word, with both to tell: said, updated, changed, and off the bill', () => {
    if (both === undefined) throw new Error('expected the alert that tells both');
    const { worded, lineId } = alertAbout(both);
    const quantity: Question = { field: 'quantity', lineId };
    const discount: Question = { field: 'discount', lineId };
    const two = 'Two packets of instant coffee are on the register.';
    const coffee = line(SKU.coffee, { quantity: 2, discountPaise: DISCOUNT, lineId });
    const cases: readonly (readonly [Partial<BasketFacts>, string, readonly Question[]])[] = [
      [
        { lines: [coffee] },
        `${two} Instant coffee now has a discount of forty rupees.`,
        [quantity, discount],
      ],
      [
        { lines: [{ ...coffee, discountPaise: 0 }] },
        `${two} Instant coffee no longer has a discount.`,
        [quantity, discount],
      ],
      [
        { lines: [coffee], discountsComplete: false },
        `${two} The discount on instant coffee changed.`,
        [quantity],
      ],
      [
        { lines: [{ ...coffee, discountPaise: 0.5 }] },
        `${two} The discount on instant coffee changed.`,
        [quantity],
      ],
      [
        { lines: [{ ...coffee, quantity: 100 }] },
        'Instant coffee was updated. Instant coffee now has a discount of forty rupees.',
        [discount],
      ],
      [
        { lines: [{ ...coffee, quantity: 100 }], discountsComplete: false },
        'Instant coffee was updated. The discount on instant coffee changed.',
        [],
      ],
      [
        { removed: [{ ...coffee, quantity: 0 }], discountsComplete: false },
        'Instant coffee is no longer on the bill.',
        [quantity],
      ],
    ];
    for (const [parts, words, stated] of cases) {
      expect(worded({ ...view(), ...parts })).toEqual({ words, states: stated });
    }
  });

  /**
   * Bills with the line of an alert off them, among the removed lines and among the lines with a
   * quantity of zero, and instant coffee on them as another line, changed like this.
   */
  function scannedAgain(lineId: LineId, changes: Partial<LineFacts> = {}): readonly BasketFacts[] {
    const off = line(SKU.coffee, { quantity: 0, lineId });
    const again = {
      ...line(SKU.coffee, {
        quantity: 2,
        discountPaise: DISCOUNT,
        lineId: lineIdOf(SKU.coffee, 2),
      }),
      ...changes,
    };
    return [
      view({ lines: [again, ...OTHERS], removed: [off] }),
      view({ lines: [off, again, ...OTHERS] }),
    ];
  }

  for (const alert of ALERTS) {
    it(`[F08] ${alert.about}, then the line off the bill and its item scanned again: a fact is stated exactly when changing it alone changes the words: the new line's quantity, under the line of the alert; never the new line's discount or price`, () => {
      const { worded, lineId } = alertAbout(alert);
      const tellsQuantity = alert.fields.includes('quantity');
      for (const made of scannedAgain(lineId)) {
        for (const discountsComplete of [true, false]) {
          const bill = { ...made, discountsComplete };
          const { words, states } = worded(bill);
          expect(words).toMatch(/^Instant coffee was removed and added again\./);
          expect(words).not.toMatch(/no longer|discount/);
          const lines = (field: Field): LineFacts[] =>
            bill.lines.map((each) =>
              each.lineId === lineIdOf(SKU.coffee, 2) ? altered(each, field) : each,
            );
          const given = (['quantity', 'discount', 'unitPrice', 'linePrice'] as const).filter(
            (field) => worded({ ...bill, lines: lines(field) }).words !== words,
          );
          expect(given).toEqual(tellsQuantity ? ['quantity'] : []);
          expect(states, words).toEqual(given.map((field) => ({ field, lineId })));
        }
      }
    });
  }

  it('[F08] word for word, the line off the bill and its item scanned again: how many there are now when that can be said, and nothing of the discount of the new line', () => {
    const again = 'Instant coffee was removed and added again.';
    const two = 'Two packets of instant coffee are on the register.';
    const unsaid = 'Instant coffee was updated.';
    const stopped = 'I have stopped following it.';
    const [scan, discount, scanAndDiscount, followed] = ALERTS;
    const cases = [
      [scan, `${again} ${two}`, `${again} ${unsaid}`],
      [discount, again, again],
      [scanAndDiscount, `${again} ${two}`, `${again} ${unsaid}`],
      [followed, `${again} ${two} ${stopped}`, `${again} ${unsaid} ${stopped}`],
    ] as const;
    for (const [alert, counted, uncounted] of cases) {
      if (alert === undefined) throw new Error('expected an alert');
      const { worded, lineId } = alertAbout(alert);
      const states = alert === discount ? [] : [{ field: 'quantity', lineId }];
      for (const bill of scannedAgain(lineId)) {
        expect(worded(bill)).toEqual({ words: counted, states });
      }
      for (const quantity of [100, 2.5]) {
        for (const bill of scannedAgain(lineId, { quantity })) {
          expect(worded(bill)).toEqual({ words: uncounted, states: [] });
        }
      }
    }
  });
});

describe('[F08] what the item line of the keypad menu states', () => {
  /** The first item line of a menu opened at instant coffee, as a call queues it. */
  function itemLine(): { readonly worded: Worded; readonly lineId: LineId } {
    const h = callHarness();
    createGuidedMenu(h.deps).open(h.session);
    expect(h.queued).toHaveLength(1);
    expect(h.queued[0]?.states?.(), 'before it is worded').toEqual([]);
    return { worded: lastQueued(h), lineId: h.line(SKU.coffee).lineId };
  }

  it('[F08] the quantity of its item exactly when the words say it, by what each sentence says; nothing when only the name is said', () => {
    const { worded, lineId } = itemLine();
    const seen = { stated: 0, not: 0 };
    for (const [name, made] of [...BILLS, ...OUT_OF_RANGE]) {
      const { words, states } = worded(withCoffeeAs(made, lineId));
      const given = factsIn(words, OFFERED).map((field) => ({ field, lineId }));
      expect(states, `${name}: ${words}`).toEqual(given);
      seen[given.length === 0 ? 'not' : 'stated'] += 1;
    }
    expect(Math.min(seen.stated, seen.not)).toBeGreaterThan(0);
  });

  it('[F08] the quantity of its item exactly when changing that quantity alone changes the words', () => {
    const { worded, lineId } = itemLine();
    for (const [name, made] of BILLS) {
      const bill = withCoffeeAs(made, lineId);
      const { words, states } = worded(bill);
      expect(states, `${name}: ${words}`).toEqual(changing(bill, worded, 'quantity'));
    }
  });

  it('[F08] word for word: said, off the bill, scanned again as another line, a quantity that cannot be said, and a bill that cannot be checked', () => {
    const { worded, lineId } = itemLine();
    const coffee = line(SKU.coffee, { quantity: 2, lineId });
    const removed = [{ ...coffee, quantity: 0 }];
    const keys = 'Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';
    const name = `Keypad menu. Instant coffee. ${keys}`;
    const cases: readonly (readonly [BasketView, string, readonly Question[]])[] = [
      [
        view({ lines: [coffee] }),
        `Keypad menu. Instant coffee, two packets. ${keys}`,
        [{ field: 'quantity', lineId }],
      ],
      [view({ lines: OTHERS, removed }), name, []],
      [view({ lines: [...OTHERS, line(SKU.coffee)], removed }), name, []],
      [view({ lines: [{ ...coffee, quantity: 100 }] }), name, []],
      [view({ lines: [{ ...coffee, quantity: 2.5 }] }), name, []],
      [UNAVAILABLE.stale, name, []],
      [UNAVAILABLE.gap, name, []],
      [UNAVAILABLE.notLinked, name, []],
    ];
    for (const [bill, words, stated] of cases) {
      expect(worded(bill)).toEqual({ words, states: stated });
    }
  });

  it('[F08] after the item the menu stood on left the bill: the quantity of the first item exactly when the words say it, by what each sentence says and as changing it alone changes them; nothing of the item that left, off the bill or scanned again', () => {
    const h = callHarness();
    const menu = createGuidedMenu(h.deps);
    const { lineId } = h.line(SKU.coffee);
    const rice = h.line(SKU.rice).lineId;
    menu.open(h.session);
    menu.act({ kind: 'nextItem' }, h.session);
    h.settle();
    h.facades.register.setQuantity(SKU.rice, 0);
    menu.act({ kind: 'chooseItem' }, h.session);
    expect(h.queued.at(-1)?.states?.(), 'before it is worded').toEqual([]);
    const worded = lastQueued(h);

    const off = line(SKU.rice, { quantity: 0, lineId: rice });
    const again = line(SKU.rice, { quantity: 3, lineId: lineIdOf(SKU.rice, 2) });
    const gone = 'That item is no longer on the bill. Back to the first item.';
    const added = 'That item was removed and added again. Back to the first item.';
    const seen = { stated: 0, not: 0 };
    for (const [name, made] of [...BILLS, ...OUT_OF_RANGE]) {
      const bill = withCoffeeAs(made, lineId);
      const others = bill.lines.filter((each) => each.item.sku !== SKU.rice);
      const removed = [...bill.removed, off];
      for (const [lead, each] of [
        [gone, { ...bill, lines: others, removed }],
        [added, { ...bill, lines: [...others, again], removed }],
        [added, { ...bill, lines: [off, ...others, again] }],
      ] as const) {
        const { words, states } = worded(each);
        expect(words.startsWith(`${lead} Instant coffee`), `${name}: ${words}`).toBe(true);
        const given = factsIn(words, OFFERED_AGAIN).map((field) => ({ field, lineId }));
        expect(states, `${name}: ${words}`).toEqual(given);
        // The line of rice that left the bill is never changed again: every other line is.
        const changed = changing(each, worded, 'quantity').filter((of) => of.lineId !== rice);
        expect(changed, `${name}: ${words}`).toEqual(given);
        seen[given.length === 0 ? 'not' : 'stated'] += 1;
      }
    }
    expect(Math.min(seen.stated, seen.not)).toBeGreaterThan(0);
    for (const unavailable of Object.values(UNAVAILABLE)) {
      const { words, states } = worded(unavailable);
      expect(factsIn(words, OFFERED_AGAIN)).toEqual([]);
      expect(states).toEqual([]);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The record built today
 * ------------------------------------------------------------------------------------------ */

describe('[F08] the record built today', () => {
  /** An object every use of which is written down, and then throws when `fails` is given. */
  const watched = <T extends object>(name: string, used: string[], fails?: string): T => {
    const use = <R>(what: string, result: R): R => {
      used.push(what);
      if (fails !== undefined) throw new Error(fails);
      return result;
    };
    return new Proxy({} as T, {
      get: (_target, key) => use(`${name}.${String(key)}`, undefined),
      has: (_target, key) => use(`${String(key)} in ${name}`, false),
      ownKeys: () => use(`the keys of ${name}`, []),
    });
  };

  it('[F08] does nothing before it is told something: building it uses nothing it is handed, so it reads no bill, starts no timer, logs nothing and says nothing, and neither does the end of a call that was told nothing', () => {
    const used: string[] = [];
    const record = createSpokenFacts(watched<SpokenFactsDeps>('deps', used));
    expect(used, 'building it').toEqual([]);
    expect(Object.keys(record).sort()).toEqual(['noticed', 'said', 'stop']);
    expect(Object.isFrozen(record)).toBe(true);
    expect(record.stop()).toBeUndefined();
    expect(used, 'and the end of the call').toEqual([]);
    // Nothing is told after the end; if it were, nothing would come of it.
    const notice = { kind: 'availability', view: UNAVAILABLE.stale } as const;
    expect(record.noticed(notice, watched<FactsSession>('session', used))).toBeUndefined();
    expect(record.said(watched<SaidLine>('line', used))).toBeUndefined();
    expect(used, 'and after it').toEqual([]);
  });

  it('[F08] gives nothing back and throws nothing when everything it is handed throws: a notice, a line and the end of the call are told, and what it logs is its fixed words alone', () => {
    const logged: unknown[][] = [];
    const used: string[] = [];
    const fails = 'The total of ₹1,140 for instant coffee cannot be read.';
    const deps: SpokenFactsDeps = {
      ...watched<SpokenFactsDeps>('deps', []),
      ...Object.fromEntries(
        ['clock', 'scheduler', 'view', 'words', 'lineChangeKey', 'speakingMs'].map((name) => [
          name,
          watched(`deps.${name}`, used, fails),
        ]),
      ),
      logger: { warn: (...line: unknown[]) => logged.push(line) } as unknown as AppLogger,
    };
    const session = watched<FactsSession>('session', used, fails);
    const record = createSpokenFacts(deps);
    for (const kind of ['stale', 'gap', 'notLinked'] as const) {
      const notice = { kind: 'availability', view: UNAVAILABLE[kind] } as const;
      expect(record.noticed(notice, session)).toBeUndefined();
    }
    expect(record.noticed({ kind: 'availability', view: sampleView() }, session)).toBeUndefined();
    expect(record.said(watched<SaidLine>('line', used, fails))).toBeUndefined();
    const answered: SaidLine = {
      priority: 'answer',
      words: 'Your current total is one thousand one hundred forty rupees.',
      states: [{ field: 'total' }],
      at: 0,
      view: () => {
        throw new Error(fails);
      },
    };
    expect(record.said(answered)).toBeUndefined();
    expect(record.stop()).toBeUndefined();
    expect(used.length, 'what it was handed was used, and threw').toBeGreaterThan(0);
    expect(logged.length).toBeGreaterThan(0);
    for (const each of logged) {
      expect(each).toEqual([{ event: 'spokenFactsFailed' }, 'the record of spoken facts failed']);
    }
  });

  it('[F08] a log that throws as well never reaches the call either', () => {
    const used: string[] = [];
    const record = createSpokenFacts(watched<SpokenFactsDeps>('deps', used, 'deps'));
    const session = watched<FactsSession>('session', used, 'session');
    const notice = { kind: 'availability', view: UNAVAILABLE.stale } as const;
    expect(record.noticed(notice, session)).toBeUndefined();
    expect(record.said(watched<SaidLine>('line', used, 'line'))).toBeUndefined();
    expect(record.stop()).toBeUndefined();
    expect(used).toContain('deps.logger');
  });

  it('[F08] each call gets its own', () => {
    const deps = {} as SpokenFactsDeps;
    expect(createSpokenFacts(deps)).not.toBe(createSpokenFacts(deps));
  });
});
