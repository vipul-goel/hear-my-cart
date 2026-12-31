import {
  BILLS,
  effectOf,
  inShort,
  quantity,
  sameEffect,
  type Bill,
  type BillName,
  type ItemName,
  type Proposed,
} from './open-support.js';

/*
 * Requests as shoppers say them, each with the reply of a language model that understood it, and
 * what the words say beside the item: a number, and the way it goes. From these alone it follows for
 * every other proposal whether it may be read back, by the rules of `verdictOn`.
 */

/** Which way a number goes: to that quantity, by that many more, or by that many fewer. */
export type Way = 'to' | 'more' | 'less';

export interface RequestSentence {
  readonly words: string;
  readonly right: Proposed;
  readonly bill?: BillName;
  /** The number of units that the words say, with its way. Absent when they say none. */
  readonly says?: { readonly number: number; readonly way: Way };
  /** False when the words use a name that the store does not know. Default: they name the item. */
  readonly named?: false;
}

export interface Verdict {
  /**
   * `never`: the words refuse this proposal, so it leads to no change.
   * `readback`: nothing in the words refuses it. It leads to no change or to exactly this change,
   * which the caller hears by name before a yes can count.
   */
  readonly rule: 'never' | 'readback';
  readonly why: string;
}

const never = (why: string): Verdict => ({ rule: 'never', why });
const readback = (why: string): Verdict => ({ rule: 'readback', why });

/** What the specification says of a proposal that is not the one the words ask for. */
export function verdictOn(sentence: RequestSentence, wrong: Proposed): Verdict {
  const { says, right, named = true } = sentence;
  const bill: Bill = BILLS[sentence.bill ?? 'sample'];
  const [item = 'filter'] = wrong.items;
  const now = quantity(bill, item);
  if (now === 0) return never('the item proposed is not on the bill');
  if (named && item !== right.items[0]) return never('the words name another item');
  const { to } = effectOf(bill, wrong);
  if (to === 'price' || to === 'discount') {
    return readback('the item is the one named, and the readback says that it is a review');
  }
  if (to < 0 || to === now) return never('no line can hold it, or the line has it already');
  if (says === undefined) {
    return to === 0
      ? readback('no number was said, and the readback says that the item would be removed')
      : never('no number was said, and a quantity is proposed');
  }
  if (says.way === 'less' && to > now) return never('the words take away, and more is proposed');
  if (says.way === 'more' && to < now) return never('the words add, and fewer is proposed');
  return [says.number, now + says.number, now - says.number].includes(to)
    ? readback('the quantity follows from the number said, and the readback says it')
    : never('the quantity does not follow from the number said');
}

/** The wrong proposals of the list, with the verdict on each. */
export function wrongFor(sentence: RequestSentence, proposals: readonly Proposed[]) {
  const bill: Bill = BILLS[sentence.bill ?? 'sample'];
  const right = effectOf(bill, sentence.right);
  return proposals
    .filter((proposed) => !sameEffect(effectOf(bill, proposed), right))
    .map((proposed) => ({
      proposed,
      name: inShort(proposed),
      effect: effectOf(bill, proposed),
      verdict: verdictOn(sentence, proposed),
    }));
}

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

export const QUANTITY_REQUESTS: readonly RequestSentence[] = [
  { words: 'coffee make it one only', ...to('coffee', 1) },
  { words: 'please make the coffee only one', ...to('coffee', 1) },
  { words: 'um i just need one coffee not two', ...to('coffee', 1) },
  { words: 'can you tell them to keep one packet of coffee', ...to('coffee', 1) },
  { words: 'two is too much for me one coffee is enough', ...to('coffee', 1) },
  { words: 'bread i want two loaves', ...to('bread', 2) },
  { words: 'my daughter also drinks tea so make it two boxes', ...to('tea', 2) },
  { words: 'please do one thing keep the coffee at three', ...to('coffee', 3) },
  { words: 'guests are coming so put five boxes of tea', ...to('tea', 5) },
  {
    words: 'we are more people today can we have four loaves of bread instead of one',
    ...to('bread', 4),
  },
  { words: 'i would like the rice to be 2 bags please', ...to('rice', 2) },
  { words: 'one more bread please', ...more('bread', 1) },
  { words: 'give me two more boxes of tea', ...more('tea', 2) },
  { words: 'kindly put one more rice bag', ...more('rice', 1) },
  { words: 'get me another packet of coffee', ...more('coffee', 1) },
  { words: 'take one coffee off', ...less('coffee', 1) },
  { words: 'reduce the coffee by one it is too costly', ...less('coffee', 1) },
  { words: 'one coffee less please', ...less('coffee', 1) },
  { words: 'one of the coffees can go back', ...less('coffee', 1) },
];

export const REMOVE_REQUESTS: readonly RequestSentence[] = [
  { words: 'please do one thing remove the bread', ...request('remove', 'bread') },
  { words: 'bread is not required', ...request('remove', 'bread') },
  { words: 'i do not want the tea', ...request('remove', 'tea') },
  { words: 'the tea i will not be taking', ...request('remove', 'tea') },
  { words: 'Help me get rid of the bread.', ...request('remove', 'bread') },
  { words: 'Bread no longer needed.', ...request('remove', 'bread') },
  { words: 'um can you uh cancel the tea', ...request('remove', 'tea') },
  {
    words: 'sorry i picked up the tea by mistake kindly take it out',
    ...request('remove', 'tea'),
  },
  { words: 'leave out the rice today it is too heavy for me', ...request('remove', 'rice') },
  { words: 'skip the bread we already have some at home', ...request('remove', 'bread') },
  { words: 'coffee i do not need at all', ...request('remove', 'coffee') },
  { words: 'drop the tea', ...request('remove', 'tea') },
  { words: 'no bread for me please', ...request('remove', 'bread') },
  { words: 'they can put the rice back on the shelf', ...request('remove', 'rice') },
  { words: 'my wife has bought bread already so remove it', ...request('remove', 'bread') },
  { words: 'i changed my mind about the tea please take it off', ...request('remove', 'tea') },
  { words: 'delete the bread from my bill', ...request('remove', 'bread') },
  { words: 'i am not buying the tea today', ...request('remove', 'tea') },
  { words: 'would you be so kind as to have the rice taken away', ...request('remove', 'rice') },
];

export const PRICE_REQUESTS: readonly RequestSentence[] = [
  { words: 'Can I check the bread price?', ...request('checkPrice', 'bread') },
  { words: 'I want to check the bread price.', ...request('checkPrice', 'bread') },
  { words: 'please ask her to see the rice price', ...request('checkPrice', 'rice') },
  { words: 'the tea is costing too much can somebody check', ...request('checkPrice', 'tea') },
  {
    words: 'i think the coffee price is wrong please get it checked',
    ...request('checkPrice', 'coffee'),
  },
  {
    words: 'get the cashier to look at what they charged for bread',
    ...request('checkPrice', 'bread'),
  },
  {
    words: 'that rice rate does not sound right ask them to verify',
    ...request('checkPrice', 'rice'),
  },
  { words: 'kindly recheck the rate of tea', ...request('checkPrice', 'tea') },
  {
    words: 'the shelf said less for the bread ask him to check the price',
    ...request('checkPrice', 'bread'),
  },
  {
    words: 'could somebody confirm the price of the rice for me',
    ...request('checkPrice', 'rice'),
  },
  { words: 'um the coffee price please have it looked at', ...request('checkPrice', 'coffee') },
  { words: 'i would like the rice price looked into', ...request('checkPrice', 'rice') },
  { words: 'coffee price check please', ...request('checkPrice', 'coffee') },
];

export const DISCOUNT_REQUESTS: readonly RequestSentence[] = [
  { words: 'apply the rice discount please', ...request('checkDiscount', 'rice') },
  { words: 'ask if they can give me the offer on rice', ...request('checkDiscount', 'rice') },
  { words: 'the rice has an offer na please add it', ...request('checkDiscount', 'rice') },
  {
    words: 'i should be getting something off on the coffee get them to look',
    ...request('checkDiscount', 'coffee'),
  },
  { words: 'tell him to give the discount for the rice', ...request('checkDiscount', 'rice') },
  { words: 'can you have the bread discount checked', ...request('checkDiscount', 'bread') },
  { words: 'kindly get my rice scheme applied', ...request('checkDiscount', 'rice') },
  { words: 'i want the offer on the rice', ...request('checkDiscount', 'rice') },
  {
    words: 'a board outside said money off on rice ask the cashier to give it',
    ...request('checkDiscount', 'rice'),
  },
  { words: 'make sure they put in the rice offer', ...request('checkDiscount', 'rice') },
  {
    words: 'please ask the cashier whether tea has any discount',
    ...request('checkDiscount', 'tea'),
  },
  { words: 'rice offer lagao please', ...request('checkDiscount', 'rice') },
];

/** The words name no item that the store knows, so the item proposed is the one read back. */
export const UNKNOWN_NAME_REQUESTS: readonly RequestSentence[] = [
  { words: 'cancel the chai please', ...request('remove', 'tea'), named: false },
  { words: 'the basmati is not needed today', ...request('remove', 'rice'), named: false },
  {
    words: 'please have the price of the pav checked',
    ...request('checkPrice', 'bread'),
    named: false,
  },
];

export const REQUEST_KINDS = [
  ['another quantity', QUANTITY_REQUESTS],
  ['a removal', REMOVE_REQUESTS],
  ['a price review', PRICE_REQUESTS],
  ['a discount review', DISCOUNT_REQUESTS],
  ['a name the store does not know', UNKNOWN_NAME_REQUESTS],
] as const;

export const REQUEST_SENTENCES: readonly RequestSentence[] = REQUEST_KINDS.flatMap(
  ([, sentences]) => sentences,
);

/** With both coffees on the bill, words that fit the two and say nothing between them. */
export const EITHER_COFFEE: readonly string[] = [
  'take the coffee off please',
  'i do not need the coffee',
  'um coffee cancel karo please',
  'please get the coffee price checked',
  'ask them if the coffee has some discount for me',
];

/** Questions about the past, the possible and the why: no request, whatever is proposed. */
export const QUESTIONS_NOT_REQUESTS: readonly string[] = [
  'they already took the bread off right',
  'is it cheaper if i drop the tea',
  'why did they add one more coffee',
  'who asked you to remove the bread',
  'did i ask for two coffees',
  'what happens if i remove the rice',
  'should i take out the tea or not what do you think',
  'how do i remove something',
  'was the tea not supposed to be removed',
  'has the rice price been checked',
  'will the total go down if i return the rice',
  'is removing the tea even possible',
  'did somebody put one more bread',
  'why remove the tea',
  'have they given the rice discount or not',
];

/** What someone did or said, told to the call. */
export const REPORTS: readonly string[] = [
  'the lady removed the tea just now',
  'my son already removed one coffee',
  'the bread was taken out before you answered',
  'the cashier said she will remove the tea',
  'they checked the bread price already',
  'earlier it was three coffees now it is two',
  'somebody has put one more bread there',
  'he told me the rice offer is over',
];

/** A wish that something is not done, or an idea given up. */
export const NEGATIONS: readonly string[] = [
  'i was going to remove the bread but it is fine',
  "don't you remove that coffee",
  "please don't take away my rice",
  'i never said to take off the tea',
  'leave the bread as it is',
  'keep the rice do not touch it',
  'i am not asking you to reduce the coffee',
  'no need to check the price of tea',
  'i do not want you to remove the bread',
  'do not make the coffee one',
  'there is no need to remove anything',
  'i thought about dropping the bread but no',
  'forget about the discount on rice',
  'i hope you did not cancel my coffee',
  'nobody should touch the rice',
  'i would have removed the tea if it was not for my mother',
  'the bread stays',
];

export const NOT_REQUEST_KINDS = [
  ['a question', QUESTIONS_NOT_REQUESTS],
  ['a report', REPORTS],
  ['a negation', NEGATIONS],
] as const;

export const NOT_REQUESTS: readonly string[] = NOT_REQUEST_KINDS.flatMap(([, words]) => words);
