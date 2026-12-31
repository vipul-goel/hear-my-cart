import {
  BILLS,
  NOT_CHANGED,
  NOT_ON_BILL_YET,
  NO_SUCH_DATA,
  TAKEN_OFF,
  WOULD_BE,
  having,
  linePrice,
  offer,
  onBill,
  total,
  unit,
  type Asked,
  type BillName,
  type ItemName,
} from './open-support.js';
import { NO_ITEM_DISCOUNT, RICE_SIZE } from '../queries/spoken.js';

/*
 * Questions as shoppers say them, each with the reply of a language model that understood it, and
 * with what the caller must hear over the bill named. The words have no capitals and no punctuation
 * where speech recognition would write none. The amounts are worked out from the fixture.
 */

export interface QuestionSentence {
  readonly words: string;
  readonly asks: readonly Asked[];
  /** The bill it is asked about. Default: the sample. */
  readonly bill?: BillName;
  /** The amounts that must be said, and those that may be said too. */
  readonly says?: readonly number[];
  readonly may?: readonly number[];
  /** The items that must be named, and those that must not be. */
  readonly names?: readonly ItemName[];
  readonly without?: readonly ItemName[];
  /** What else must hold of the words, and what must not. */
  readonly like?: readonly RegExp[];
  readonly unlike?: readonly RegExp[];
}

const { sample, riceOff } = BILLS;

const linesOf = (bill: typeof sample): number[] =>
  onBill(bill).map((name) => linePrice(bill, name));
const unitsOf = (bill: typeof sample): number[] => onBill(bill).map(unit);
/** The unit prices may stand beside the line prices; the total always follows the whole bill. */
const WHOLE_BILL = {
  says: [...linesOf(sample), total(sample)],
  may: unitsOf(sample),
  names: ['coffee', 'rice', 'bread', 'tea'],
  without: ['filter'],
} as const satisfies Partial<QuestionSentence>;

/** The offer on the rice, told as an offer that the bill does not have yet. */
const RICE_OFFER = {
  says: [offer('rice')],
  names: ['rice'],
  like: [NOT_ON_BILL_YET],
  unlike: [NO_ITEM_DISCOUNT, TAKEN_OFF],
} as const satisfies Partial<QuestionSentence>;

/** The discount that is on the rice line. */
const RICE_DISCOUNT = {
  bill: 'riceOff',
  says: [offer('rice')],
  may: [unit('rice'), linePrice(riceOff, 'rice')],
  names: ['rice'],
  unlike: [NO_ITEM_DISCOUNT, NOT_ON_BILL_YET],
} as const satisfies Partial<QuestionSentence>;

/** Which lines a question is about. */
export const WHICH_LINES: readonly QuestionSentence[] = [
  {
    words: 'tell me about the tea please',
    asks: [{ ask: 'line', items: ['tea'] }],
    says: [linePrice(sample, 'tea')],
    names: ['tea'],
    without: ['rice', 'bread'],
  },
  {
    words: 'um what all have they put down for rice',
    asks: [{ ask: 'line', items: ['rice'] }],
    says: [linePrice(sample, 'rice')],
    names: ['rice'],
    without: ['tea'],
  },
  {
    words: 'tell me the details of coffee and tea both',
    asks: [{ ask: 'line', items: ['coffee', 'tea'] }],
    says: [linePrice(sample, 'coffee'), linePrice(sample, 'tea')],
    may: [unit('coffee')],
    names: ['coffee', 'tea'],
    without: ['rice', 'bread'],
  },
  { words: 'read me everything that is in there', asks: [{ ask: 'line' }], ...WHOLE_BILL },
  { words: 'what all things are there in my bill', asks: [{ ask: 'line' }], ...WHOLE_BILL },
  { words: 'so um what have i got so far', asks: [{ ask: 'line' }], ...WHOLE_BILL },
  {
    words: 'madam please one by one tell me all the items i cannot see the screen',
    asks: [{ ask: 'line' }],
    ...WHOLE_BILL,
  },
  { words: 'go through the whole thing slowly for me', asks: [{ ask: 'line' }], ...WHOLE_BILL },
  {
    words: 'which of these has got money taken off already',
    asks: [{ ask: 'line', of: 'discounted' }],
    ...RICE_DISCOUNT,
    without: ['tea', 'bread'],
  },
  {
    words: 'any item where they cut the price for me',
    asks: [{ ask: 'discount', of: 'discounted' }],
    ...RICE_DISCOUNT,
    without: ['tea', 'bread'],
  },
  {
    words: 'which things in this are already cheaper for me',
    asks: [{ ask: 'discount', of: 'discounted' }],
    ...RICE_OFFER,
  },
  {
    words: 'what offers am i missing out on',
    asks: [{ ask: 'offer', of: 'offered' }],
    ...RICE_OFFER,
  },
  {
    words: 'is something on offer that they have not given me yet',
    asks: [{ ask: 'offer', of: 'offered' }],
    ...RICE_OFFER,
  },
  {
    words: 'which one did i take more than one of',
    asks: [{ ask: 'quantity', of: 'several' }],
    names: ['coffee'],
    without: ['rice', 'bread', 'tea'],
    like: [/\btwo\b/i],
  },
  {
    words: 'anything that is there more than once',
    asks: [{ ask: 'line', of: 'several' }],
    says: [linePrice(sample, 'coffee')],
    may: [unit('coffee')],
    names: ['coffee'],
    without: ['rice', 'bread', 'tea'],
    like: [/\btwo\b/i],
  },
  {
    words: 'which item did they take off from my bill',
    asks: [{ ask: 'line', of: 'removed' }],
    bill: 'breadGone',
    may: [unit('bread')],
    names: ['bread'],
    without: ['rice', 'tea', 'coffee'],
  },
  {
    words: 'has anything gone out of my bag since we started',
    asks: [{ ask: 'onBill', of: 'removed' }],
    bill: 'breadGone',
    names: ['bread'],
    without: ['rice', 'tea', 'coffee'],
  },
  {
    words: 'what else do you people sell that i have not taken',
    asks: [{ ask: 'line', of: 'store' }],
    may: [unit('filter')],
    names: ['filter'],
    without: ['rice', 'bread', 'tea'],
  },
  {
    words: 'anything else in the shop that is not in my bag and for how much',
    asks: [{ ask: 'unitPrice', of: 'store' }],
    says: [unit('filter')],
    names: ['filter'],
    without: ['rice', 'bread', 'tea'],
  },
];

/** What is told of an item. */
export const WHAT_OF_THEM: readonly QuestionSentence[] = [
  {
    words: 'how many loaves of bread are there',
    asks: [{ ask: 'quantity', items: ['bread'] }],
    names: [],
    like: [/\bone loaf\b/i],
  },
  {
    words: 'uh coffee is how many only',
    asks: [{ ask: 'quantity', items: ['coffee'] }],
    like: [/\btwo packets\b/i],
  },
  {
    words: 'how big is the rice bag they gave me',
    asks: [{ ask: 'size', items: ['rice'] }],
    like: [RICE_SIZE],
  },
  {
    words: 'the tea is which size actually small one or big one',
    asks: [{ ask: 'size', items: ['tea'] }],
    like: [/\b(?:250|two hundred (?:and )?fifty)\b/i],
  },
  {
    words: 'each packet of coffee is how much',
    asks: [{ ask: 'unitPrice', items: ['coffee'] }],
    says: [unit('coffee')],
  },
  {
    words: 'one bag of this rice what is the rate',
    asks: [{ ask: 'unitPrice', items: ['rice'] }],
    says: [unit('rice')],
  },
  {
    words: 'for the coffees together how much are they charging',
    asks: [{ ask: 'linePrice', items: ['coffee'] }],
    says: [linePrice(sample, 'coffee')],
    may: [unit('coffee')],
  },
  {
    words: 'what am i paying for the bread',
    asks: [{ ask: 'linePrice', items: ['bread'] }],
    says: [linePrice(sample, 'bread')],
  },
  {
    words: 'after the cut how much is the rice now',
    asks: [{ ask: 'linePrice', items: ['rice'] }],
    bill: 'riceOff',
    says: [linePrice(riceOff, 'rice')],
    may: [unit('rice'), offer('rice')],
    unlike: [NOT_ON_BILL_YET],
  },
  {
    words: 'did the rice get anything off',
    asks: [{ ask: 'discount', items: ['rice'] }],
    ...RICE_OFFER,
  },
  {
    words: 'did they give me something less on the rice',
    asks: [{ ask: 'discount', items: ['rice'] }],
    ...RICE_DISCOUNT,
  },
  {
    words: 'is some scheme going on for rice',
    asks: [{ ask: 'offer', items: ['rice'] }],
    ...RICE_OFFER,
  },
  {
    words: 'is there some offer on tea also',
    asks: [{ ask: 'offer', items: ['tea'] }],
    names: ['tea'],
    unlike: [NOT_ON_BILL_YET, TAKEN_OFF],
  },
  {
    words: 'is my tea there or did they forget it',
    asks: [{ ask: 'onBill', items: ['tea'] }],
    names: ['tea'],
    unlike: [/\bnot on\b/i],
  },
  {
    words: 'by any chance is there filter coffee in my bag',
    asks: [{ ask: 'onBill', items: ['filter'] }],
    names: ['filter'],
    may: [unit('filter')],
    like: [/\bnot on (?:the|your) bill\b/i],
  },
  {
    words: 'what would filter coffee cost me in this shop',
    asks: [{ ask: 'unitPrice', items: ['filter'] }],
    says: [unit('filter')],
    names: ['filter'],
    like: [/\bnot on (?:the|your) bill\b/i],
  },
];

/**
 * One bag of rice is the dearest by its unit price, and the two packets of coffee by their line
 * price. Either is an answer, when it says which price it goes by.
 */
const DEAREST = {
  may: [unit('rice'), linePrice(sample, 'coffee')],
  like: [
    /\bunit price\b.*\bfour hundred rupees\b.*\brice\b|\bline price\b.*\bfour hundred eighty rupees\b.*\btwo packets of instant coffee\b/i,
  ],
} as const satisfies Partial<QuestionSentence>;

/** Counts, sums and comparisons. */
export const OVER_THEM: readonly QuestionSentence[] = [
  {
    words: 'how many different things did i buy',
    asks: [{ ask: 'itemCount' }],
    like: [/\bfour\b(?: \w+)? items\b/i],
  },
  {
    words: 'in all how many pieces will i be carrying',
    asks: [{ ask: 'unitCount' }],
    like: [/\bfive\b/i],
  },
  {
    words: 'tea and bread put together is how much',
    asks: [{ ask: 'sum', items: ['tea', 'bread'] }],
    says: [linePrice(sample, 'tea') + linePrice(sample, 'bread')],
    may: [linePrice(sample, 'tea'), linePrice(sample, 'bread')],
  },
  {
    words: 'add up the coffee and the rice for me will you',
    asks: [{ ask: 'sum', items: ['coffee', 'rice'] }],
    says: [linePrice(sample, 'coffee') + linePrice(sample, 'rice')],
    may: [linePrice(sample, 'coffee'), linePrice(sample, 'rice')],
  },
  {
    words: 'which is the costliest one in this',
    asks: [{ ask: 'dearest' }],
    ...DEAREST,
    without: ['bread', 'tea'],
  },
  {
    words: 'um what is the lowest priced thing i have here',
    asks: [{ ask: 'cheapest' }],
    names: ['bread'],
    says: [unit('bread')],
    without: ['rice', 'tea', 'coffee'],
  },
  {
    words: 'out of tea and rice which one costs more',
    asks: [{ ask: 'dearest', items: ['tea', 'rice'] }],
    names: ['rice'],
    says: [unit('rice')],
    without: ['bread', 'coffee'],
    may: [unit('tea')],
  },
  {
    words: 'what did i take the most of',
    asks: [{ ask: 'mostUnits' }],
    names: ['coffee'],
    without: ['rice', 'bread', 'tea'],
    like: [/\btwo\b/i],
  },
];

/** The bill as a whole. */
export const OF_THE_BILL: readonly QuestionSentence[] = [
  {
    words: 'so how much do i have to give in all',
    asks: [{ ask: 'total' }],
    says: [total(sample)],
  },
  {
    words: 'total amount kindly',
    asks: [{ ask: 'total' }],
    says: [total(sample)],
  },
  {
    words: 'my pension money is only so much what has it come to till now',
    asks: [{ ask: 'total' }],
    says: [total(sample)],
  },
  {
    words: 'what was it before they cut the price on anything',
    asks: [{ ask: 'totalBeforeDiscounts' }],
    bill: 'riceOff',
    says: [total(sample)],
    may: [offer('rice'), total(riceOff)],
  },
  {
    words: 'altogether how much has been taken off for me',
    asks: [{ ask: 'discountsTotal' }],
    bill: 'riceOff',
    says: [offer('rice')],
    unlike: [NOT_ON_BILL_YET, NO_ITEM_DISCOUNT],
  },
  {
    words: 'all the reductions put together come to how much',
    asks: [{ ask: 'discountsTotal' }],
    ...RICE_OFFER,
  },
  {
    words: 'what did she just change on my bill',
    asks: [{ ask: 'changes' }],
    bill: 'breadGone',
    names: ['bread'],
    without: ['rice', 'tea'],
    may: [total(BILLS.breadGone)],
  },
  {
    words: 'what happened to that thing i asked for',
    asks: [{ ask: 'status' }],
    like: [/\brequest\b/i],
  },
];

const wouldBe = (bill: typeof sample): Partial<QuestionSentence> => ({
  says: [total(bill)],
  may: [total(sample)],
  like: [WOULD_BE, NOT_CHANGED],
});

/** What the total would be. The bill does not change by any of them. */
export const WHAT_IF: readonly QuestionSentence[] = [
  {
    words: 'if i keep only one coffee then what will the total be',
    asks: [{ ask: 'totalIfQuantity', items: ['coffee'], number: 1 }],
    ...wouldBe(having(sample, 'coffee', { quantity: 1 })),
  },
  {
    words: 'say i had three boxes of tea what would i be paying',
    asks: [{ ask: 'totalIfQuantity', items: ['tea'], number: 3 }],
    ...wouldBe(having(sample, 'tea', { quantity: 3 })),
  },
  {
    words: 'suppose i take one more bread how much will it come to',
    asks: [{ ask: 'totalIfChange', items: ['bread'], number: 1 }],
    ...wouldBe(having(sample, 'bread', { quantity: 2 })),
  },
  {
    words: 'with one coffee less how much is everything',
    asks: [{ ask: 'totalIfChange', items: ['coffee'], number: -1 }],
    ...wouldBe(having(sample, 'coffee', { quantity: 1 })),
  },
  {
    words: 'how much will everything be without the tea',
    asks: [{ ask: 'totalIfRemoved', items: ['tea'] }],
    ...wouldBe(having(sample, 'tea', { quantity: 0 })),
  },
  {
    words: 'if i leave the bread and the tea here what is left to pay',
    asks: [{ ask: 'totalIfRemoved', items: ['bread', 'tea'] }],
    ...wouldBe(having(having(sample, 'bread', { quantity: 0 }), 'tea', { quantity: 0 })),
  },
  {
    words: 'once the rice offer is put in what will it come to',
    asks: [{ ask: 'totalIfOffer', items: ['rice'] }],
    ...wouldBe(having(sample, 'rice', { off: offer('rice') })),
    may: [total(sample), offer('rice')],
  },
  {
    words: 'if they gave me all the offers how much would i pay',
    asks: [{ ask: 'totalIfOffer', of: 'offered' }],
    ...wouldBe(having(sample, 'rice', { off: offer('rice') })),
    may: [total(sample), offer('rice')],
  },
];

/** Two or three questions in one sentence. */
export const SEVERAL_QUESTIONS: readonly QuestionSentence[] = [
  {
    words: 'how much is the rice and what is the total',
    asks: [{ ask: 'linePrice', items: ['rice'] }, { ask: 'total' }],
    says: [linePrice(sample, 'rice'), total(sample)],
  },
  {
    words: 'tell me the tea price and also how many coffees they put',
    asks: [
      { ask: 'unitPrice', items: ['tea'] },
      { ask: 'quantity', items: ['coffee'] },
    ],
    says: [unit('tea')],
    like: [/\btwo packets\b/i],
  },
  {
    words: 'how many things is it what is the costliest and what does it all come to',
    asks: [{ ask: 'itemCount' }, { ask: 'dearest' }, { ask: 'total' }],
    says: [total(sample)],
    may: DEAREST.may,
    like: [/\bfour\b(?: \w+)? items\b/i, ...DEAREST.like],
  },
  {
    words: 'is there bread and if i drop it what would the bill be',
    asks: [
      { ask: 'onBill', items: ['bread'] },
      { ask: 'totalIfRemoved', items: ['bread'] },
    ],
    says: [total(having(sample, 'bread', { quantity: 0 }))],
    may: [total(sample)],
    names: ['bread'],
    like: [WOULD_BE, NOT_CHANGED],
  },
  {
    words: 'what size is the rice when does it expire and is any money off on it',
    asks: [
      { ask: 'size', items: ['rice'] },
      { ask: 'noData', items: ['rice'] },
      { ask: 'offer', items: ['rice'] },
    ],
    says: [offer('rice')],
    like: [RICE_SIZE, NO_SUCH_DATA, NOT_ON_BILL_YET],
    unlike: [TAKEN_OFF, NO_ITEM_DISCOUNT],
  },
  {
    words: 'bread how much tea how much',
    asks: [
      { ask: 'unitPrice', items: ['bread'] },
      { ask: 'unitPrice', items: ['tea'] },
    ],
    says: [unit('bread'), unit('tea')],
  },
];

const noAnswer = (item?: ItemName): Pick<QuestionSentence, 'asks' | 'like'> => ({
  asks: [item === undefined ? { ask: 'noData' } : { ask: 'noData', items: [item] }],
  like: [NO_SUCH_DATA],
});

/** What neither the bill nor the store's list can tell. */
export const NO_DATA: readonly QuestionSentence[] = [
  { words: 'till what date is the bread good', ...noAnswer('bread') },
  { words: 'does the tea have any sugar mixed in it', ...noAnswer('tea') },
  { words: 'is this rice the long grain one or what', ...noAnswer('rice') },
  { words: 'on which shelf do they keep the coffee', ...noAnswer('coffee') },
  { words: 'my bag feels heavy how many kilos is it altogether', ...noAnswer() },
  { words: 'who is the maker of this tea', ...noAnswer('tea') },
  { words: 'is the bread soft today', ...noAnswer('bread') },
];

/** The owner's sentences that a question answers. */
export const PLAIN_QUESTIONS: readonly QuestionSentence[] = [
  {
    words: 'is there any discount on any item',
    asks: [{ ask: 'discount' }],
    ...RICE_OFFER,
  },
  { words: 'list the items in the bag', asks: [{ ask: 'line' }], ...WHOLE_BILL },
];

export const QUESTION_KINDS = [
  ['which lines', WHICH_LINES],
  ['what is told of them', WHAT_OF_THEM],
  ['counts, sums and comparisons', OVER_THEM],
  ['the bill as a whole', OF_THE_BILL],
  ['what the total would be', WHAT_IF],
  ['several questions', SEVERAL_QUESTIONS],
  ['what the data cannot tell', NO_DATA],
  ['two sentences of a shopper, word for word', PLAIN_QUESTIONS],
] as const;

export const QUESTION_SENTENCES: readonly QuestionSentence[] = QUESTION_KINDS.flatMap(
  ([, sentences]) => sentences,
);
