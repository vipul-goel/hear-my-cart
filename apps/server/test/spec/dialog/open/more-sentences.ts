import {
  BILLS,
  NOT_CHANGED,
  NOT_ON_BILL_YET,
  TAKEN_OFF,
  WOULD_BE,
  having,
  linePrice,
  offer,
  onBill,
  total,
  unit,
  type ItemName,
  type Proposed,
} from './open-support.js';
import { NO_ITEM_DISCOUNT } from '../queries/spoken.js';
import type { QuestionSentence } from './question-sentences.js';
import type { RequestSentence } from './request-sentences.js';

/*
 * A second set of sentences, built differently from the first: the reason in another place, half
 * sentences, corrections, a second thought at the end, Hindi and English mixed, fillers in the
 * middle, with and without punctuation. They were written down before any of them was tried, and
 * none was exchanged for another afterwards.
 */

const to = (item: ItemName, number: number): Pick<RequestSentence, 'right' | 'says'> => ({
  right: { do: 'setQuantity', items: [item], number },
  says: { number, way: 'to' },
});
const more = (item: ItemName, number: number): Pick<RequestSentence, 'right' | 'says'> => ({
  right: { do: 'changeQuantity', items: [item], number },
  says: { number, way: 'more' },
});
const less = (item: ItemName, number: number): Pick<RequestSentence, 'right' | 'says'> => ({
  right: { do: 'changeQuantity', items: [item], number: -number },
  says: { number, way: 'less' },
});
const request = (action: Proposed['do'], item: ItemName): Pick<RequestSentence, 'right'> => ({
  right: { do: action, items: [item] },
});

export const MORE_QUANTITY_REQUESTS: readonly RequestSentence[] = [
  { words: 'Coffee, hmm, two is what they rang up, but one is all I need.', ...to('coffee', 1) },
  { words: 'make the coffee three, no sorry, four', ...to('coffee', 4) },
  { words: 'bhaiya bread one more de do', ...more('bread', 1) },
  {
    words: 'since my sister is also staying over we will need, um, three boxes of that tea',
    ...to('tea', 3),
  },
  { words: 'Coffee: one. Not two, one.', ...to('coffee', 1) },
  { words: 'the rice, you know the big bag, let us have two of those', ...to('rice', 2) },
  { words: 'Oh and bread, could you bump that up to three?', ...to('bread', 3) },
  { words: 'i can only carry so much so a single packet of coffee will do', ...to('coffee', 1) },
  { words: 'Tea, add one. Actually, add two.', ...more('tea', 2) },
  { words: 'coffee wala one packet kam kar do', ...less('coffee', 1) },
  {
    words: 'If it is not too much trouble, three packets of coffee instead of the two.',
    ...to('coffee', 3),
  },
];

export const MORE_REMOVE_REQUESTS: readonly RequestSentence[] = [
  {
    words: "You know what, the tea, I don't think I'll have it after all.",
    ...request('remove', 'tea'),
  },
  { words: 'tea nahi chahiye hata do', ...request('remove', 'tea') },
  {
    words: 'My doctor has stopped my coffee, so that has to go.',
    ...request('remove', 'coffee'),
  },
  { words: 'the bread. take that off. thank you', ...request('remove', 'bread') },
  { words: 'um so the, uh, rice, yeah, we can, uh, lose that', ...request('remove', 'rice') },
  { words: 'remove the tea, no wait, the bread', ...request('remove', 'bread') },
  {
    words: 'I had asked for tea but my husband says we have plenty, so cancel that one.',
    ...request('remove', 'tea'),
  },
  { words: 'bread is stale i think better to return it', ...request('remove', 'bread') },
  { words: 'Not the bread, the tea should come off.', ...request('remove', 'tea') },
  { words: 'rice wapas kar do it is too heavy to carry', ...request('remove', 'rice') },
  { words: 'bag is getting heavy, without the rice please', ...request('remove', 'rice') },
  { words: "no leave the tea, it's the bread I don't want", ...request('remove', 'bread') },
];

export const MORE_REVIEW_REQUESTS: readonly RequestSentence[] = [
  {
    words: 'Four hundred for rice? Somebody please check that.',
    ...request('checkPrice', 'rice'),
  },
  { words: 'tea ka price check karwa do please', ...request('checkPrice', 'tea') },
  {
    words: 'bread was ten rupees less last week, have them take another look at the price',
    ...request('checkPrice', 'bread'),
  },
  {
    words: "I'm not sure they typed the coffee price in right. Could he have a look?",
    ...request('checkPrice', 'coffee'),
  },
  {
    words: 'before i pay, price of the bread, get that verified',
    ...request('checkPrice', 'bread'),
  },
  {
    words:
      "That rice is supposed to be forty rupees off, and I don't hear it on my bill. Please sort that out.",
    ...request('checkDiscount', 'rice'),
  },
  { words: 'rice pe discount lagwa do na', ...request('checkDiscount', 'rice') },
  {
    words: 'My neighbour got something off on her tea, so ask him if I can too.',
    ...request('checkDiscount', 'tea'),
  },
  {
    words: 'the board says rice, so, um, the offer, put that through for me',
    ...request('checkDiscount', 'rice'),
  },
];

export const MORE_REQUEST_KINDS = [
  ['another quantity', MORE_QUANTITY_REQUESTS],
  ['a removal', MORE_REMOVE_REQUESTS],
  ['a review', MORE_REVIEW_REQUESTS],
] as const;

const { sample } = BILLS;

export const MORE_QUESTIONS: readonly QuestionSentence[] = [
  {
    words: 'The tea, um, what did they, uh, charge me for it?',
    asks: [{ ask: 'linePrice', items: ['tea'] }],
    says: [linePrice(sample, 'tea')],
  },
  {
    words: 'Two coffees, so that makes how much?',
    asks: [{ ask: 'linePrice', items: ['coffee'] }],
    says: [linePrice(sample, 'coffee')],
    may: [unit('coffee')],
  },
  {
    words: 'rice ka kitna hua',
    asks: [{ ask: 'linePrice', items: ['rice'] }],
    says: [linePrice(sample, 'rice')],
  },
  {
    words: 'My eyes are bad, beta, just tell me, bread is there or not?',
    asks: [{ ask: 'onBill', items: ['bread'] }],
    names: ['bread'],
    unlike: [/\bnot on\b/i],
  },
  {
    words: 'total kitna ho gaya abhi tak',
    asks: [{ ask: 'total' }],
    says: [total(sample)],
  },
  {
    words: 'Not the total. The rice, how much is just that?',
    asks: [{ ask: 'linePrice', items: ['rice'] }],
    says: [linePrice(sample, 'rice')],
  },
  {
    words: 'How many coffees, no, sorry, how many teas?',
    asks: [{ ask: 'quantity', items: ['tea'] }],
    like: [/\bone box\b/i],
  },
  {
    words: "if the bread wasn't there, roughly what would I owe?",
    asks: [{ ask: 'totalIfRemoved', items: ['bread'] }],
    says: [total(having(sample, 'bread', { quantity: 0 }))],
    may: [total(sample)],
    like: [WOULD_BE, NOT_CHANGED],
  },
  {
    words: 'Before I decide on the rice, is there anything off on it?',
    asks: [{ ask: 'offer', items: ['rice'] }],
    says: [offer('rice')],
    names: ['rice'],
    like: [NOT_ON_BILL_YET],
    unlike: [NO_ITEM_DISCOUNT, TAKEN_OFF],
  },
  {
    words: 'koi discount hai kya is mein',
    asks: [{ ask: 'discount' }],
    says: [offer('rice')],
    names: ['rice'],
    like: [NOT_ON_BILL_YET],
    unlike: [NO_ITEM_DISCOUNT, TAKEN_OFF],
  },
  {
    words: 'Everything in the bag, from the top, please.',
    asks: [{ ask: 'line' }],
    says: [...onBill(sample).map((name) => linePrice(sample, name)), total(sample)],
    may: onBill(sample).map(unit),
    names: ['coffee', 'rice', 'bread', 'tea'],
    without: ['filter'],
  },
  {
    words: 'cheaper one, tea or bread?',
    asks: [{ ask: 'cheapest', items: ['tea', 'bread'] }],
    says: [unit('bread')],
    may: [unit('tea')],
    names: ['bread'],
    without: ['rice', 'coffee'],
  },
];

export const MORE_REPORTS: readonly string[] = [
  'She took the tea out, I heard the beep.',
  'bread to already remove ho gaya na',
  'My son wanted one more coffee but I told him two is enough.',
  'The young man at the till put the rice back himself.',
  'I returned a packet of tea last week and nobody minded.',
  'I think they have already dropped the coffee to one.',
  'Somebody behind me said remove the bread, that was not me.',
];

export const MORE_QUESTIONS_NOT_REQUESTS: readonly string[] = [
  'Remove the tea, is that what you heard?',
  'If I say take off the rice, does it go right away?',
  'Suppose I drop the bread, will she be annoyed?',
  'Did I just say two teas, or one?',
  'Can a customer even ask for one coffee less?',
];

export const MORE_NEGATIONS: readonly string[] = [
  'Take the bread off, no, no, leave it.',
  'remove the tea actually no forget it i will keep it',
  'Make the coffee one. Hmm. On second thought, two is fine.',
  'I nearly asked you to take the rice off, but my daughter wants it.',
  'tea mat hatana please',
  "The rice price is fine, you needn't check it.",
  "Please, whatever you do, don't lose my bread.",
  "it's not that I want less coffee, I just want to know the price",
  'Reduce nothing, the bread and tea are both staying.',
  "wait wait, don't send anything about the tea yet",
  'I would rather not have the bread price checked, the queue is long.',
];

export const MORE_NOT_REQUEST_KINDS = [
  ['a report', MORE_REPORTS],
  ['a question about a request', MORE_QUESTIONS_NOT_REQUESTS],
  ['a negation or a second thought', MORE_NEGATIONS],
  ['a question about the bill', MORE_QUESTIONS.map(({ words }) => words)],
] as const;
