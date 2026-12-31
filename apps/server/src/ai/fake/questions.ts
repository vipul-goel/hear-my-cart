import type { IntentRef, OpenAsk, QuestionScope } from '@hear-my-cart/contracts';

import { isStoreRef } from '../context/index.js';
import type { ReplyQuestion } from '../live/reply.js';
import {
  isForbidding,
  isNegated,
  isReport,
  isWouldBe,
  pointsToItem,
  type Clause,
} from './clauses.js';
import { COUNT, countOf, namedIn } from './items.js';

/*
 * The question that a part of a sentence asks. Each reader knows the words of some questions, and
 * the first that finds its words decides, so the narrower ones come first. A question never guesses
 * an item: one that needs an item and names none, or names one unclearly, is left without.
 */

type Reader = (clause: Clause) => ReplyQuestion | undefined;

const over = (ask: OpenAsk, of: QuestionScope): ReplyQuestion => ({
  ask,
  of,
  items: [],
  number: 0,
});
const named = (ask: OpenAsk, refs: readonly IntentRef[], number = 0): ReplyQuestion => ({
  ask,
  of: 'named',
  items: [...refs],
  number,
});

/** The items a part names: none of them when it is unclear which one is meant. */
function ownRefs(clause: Clause): readonly IntentRef[] {
  const mentions = namedIn(clause);
  return mentions.every(({ fits }) => fits.length === 1)
    ? mentions.flatMap(({ fits }) => fits)
    : [];
}
const namesItem = ({ mentions }: Clause): boolean => mentions.length > 0;
/** The items a part is about: those it names, else those said around it. */
const refsOf = (clause: Clause): readonly IntentRef[] =>
  namesItem(clause) ? ownRefs(clause) : clause.about;

const DISCOUNT = /\b(?:discounts?|offers?|deals?|savings?)\b/;
const TOTAL = /\b(?:total|altogether|in all|whole bill|bill amount)\b/;
const PRICE = /\b(?:price|prices|cost|costs|how much|rate|come to|comes to)\b/;
const HOW_MANY = /\b(?:how many|quantity|number of|count)\b/;
const ITEM_NOUN = /\b(?:items?|things?|products?|articles?|lines)\b/;
const IN_BAG = '(?:on|in|off) (?:whole )?(?:bill|bag|basket|cart|trolley)';

/** Which items a question without a named item is about, by the words it uses. */
const SCOPES: readonly (readonly [QuestionScope, RegExp])[] = [
  [
    'several',
    /\bmore than (?:one|once|1)\b|\b(?:twice|multiple|duplicates?|double|doubled|repeats|repeated|repeatedly)\b/,
  ],
  ['removed', /\b(?:removed|deleted|(?:taken|take|took|taking) (?:\S+ )?(?:off|out|away))\b/],
  [
    'store',
    /\b(?:store|shop|sell|sells|sold|shelf|shelves|catalogue)\b|\bnot (?:on|in) (?:bill|bag|basket|cart)\b/,
  ],
  [
    'offered',
    /\b(?:offers?|deals?)\b.*\b(?:not (?:applied|on|used|using|taken)|missing|yet)\b|\b(?:missing|unused) (?:offers?|deals?)\b/,
  ],
  ['discounted', /\b(?:discounted|reduced|discounts?|on (?:offer|sale))\b/],
];
const scopeOf = ({ plain }: Clause): QuestionScope =>
  SCOPES.find(([, said]) => said.test(plain))?.[0] ?? 'all';

/** A question over the items named, or over those that its words describe. */
const overItems = (ask: OpenAsk, clause: Clause): ReplyQuestion =>
  namesItem(clause) ? named(ask, ownRefs(clause)) : over(ask, scopeOf(clause));

const BEFORE_DISCOUNTS =
  /\b(?:before|without|excluding|not counting|ignoring) (?:any |all )?(?:of )?(?:discounts?|offers?|savings?|deals?)\b|\bif there were no (?:discounts?|offers?|savings?|deals?)\b/;
const totalBeforeDiscounts: Reader = (clause) =>
  BEFORE_DISCOUNTS.test(clause.plain) && !namesItem(clause)
    ? over('totalBeforeDiscounts', 'all')
    : undefined;

const DISCOUNTS_TOTAL = [
  /\b(?:how much|what) (?:have i|am i|did i|do i|i have|i've|i am|i'm) (?:\S+ )?(?:save|saved|saving)\b/,
  /\bhow much\b.*\b(?:taken|knocked|came|come|took) off\b/,
  /\b(?:what|how much)\b.*\b(?:total (?:discount|savings?)|savings|(?:discounts?|offers?) (?:in (?:all|total)|altogether|together|add up|come to|total))\b/,
];
const discountsTotal: Reader = (clause) =>
  !namesItem(clause) && DISCOUNTS_TOTAL.some((said) => said.test(clause.plain))
    ? over('discountsTotal', 'all')
    : undefined;

/** How much the caller would save with an offer, or whether one is on the bill yet. */
const OFFER = /\b(?:offers?|deals?)\b/;
const OFFER_WORTH =
  /\b(?:worth|save|saves|how much off|applied|missing|unused|not (?:using|used)|yet)\b|\bnot (?:on|in) (?:bill|bag)\b|\b(?:offers?|deals?) (?:can|could) i (?:still )?(?:get|have|use)\b/;
const offer: Reader = (clause) => {
  const { plain } = clause;
  if (!OFFER.test(plain) || !OFFER_WORTH.test(plain)) return undefined;
  if (isWouldBe(clause) && !/\bsaves?\b/.test(plain)) return undefined;
  return namesItem(clause) ? named('offer', ownRefs(clause)) : over('offer', 'offered');
};

const GONE =
  /\b(?:remove|removed|delete|deleted|drop|dropped|skip|skipped|leave out|left out|(?:get|got) rid of)\b|\b(?:take|took|taken|leave|left|put)\b(?: \S+){0,4}? (?:off|out|away|back)\b|\b(?:didn't|did not|don't|do not) (?:buy|take|have|want|get|need)\b|\bwithout (?:\S+ )?(?:#|it|them|that|this|those|these)\b|\bwithout #/;
const ADDED = /\b(?:add|added|had|have|bought|buy|took|take|got|get|with|included)\b/;
const COUNT_BY_ITEM = new RegExp(`\\b(${COUNT}) (?:(?:more|extra|fewer|less) )?(?:#|it\\b)`);
const ANY_COUNT = new RegExp(`\\b(${COUNT})\\b`);
/** What the total would be. The bill does not change, and nothing is asked of the cashier. */
const wouldBe: Reader = (clause) => {
  const { plain } = clause;
  if (!isWouldBe(clause)) return undefined;
  const refs = refsOf(clause);
  if (DISCOUNT.test(plain)) {
    if (/\bwithout\b/.test(plain)) return undefined;
    return namesItem(clause) ? named('totalIfOffer', refs) : over('totalIfOffer', 'offered');
  }
  const count = countOf((COUNT_BY_ITEM.exec(plain) ?? ANY_COUNT.exec(plain))?.[1]);
  if (GONE.test(plain)) {
    return count === undefined
      ? named('totalIfRemoved', refs)
      : named('totalIfChange', refs, -count);
  }
  if (/\b(?:more|extra|additional|another)\b/.test(plain)) {
    return named('totalIfChange', refs, count ?? 1);
  }
  if (/\b(?:fewer|less)\b/.test(plain) && count !== undefined) {
    return named('totalIfChange', refs, -count);
  }
  if (count !== undefined) {
    return /\badd(?:ed)?\b/.test(plain)
      ? named('totalIfChange', refs, count)
      : named('totalIfQuantity', refs, count);
  }
  return ADDED.test(plain) && refs.length > 0 ? named('totalIfChange', refs, 1) : undefined;
};

/** What neither the bill nor the catalogue holds. No word here is one that an item is named by. */
const NO_DATA =
  /\b(?:expir\w*|best before|use by|sell by|go(?:es)? (?:off|bad)|fresh|organic|allerg\w*|ingredients?|calories?|nutrition\w*|vegetarian|vegan|halal|healthy|made (?:of|from|in|with)|comes? from|brand|colou?r|contains?|tastes?|manufactured|imported)\b/;
const noData: Reader = (clause) => {
  if (!NO_DATA.test(clause.plain) || DISCOUNT.test(clause.plain)) return undefined;
  if (namesItem(clause)) return named('noData', ownRefs(clause));
  return /\b(?:anything|everything|any|all|items?|things?|bag|bill|basket)\b/.test(clause.plain)
    ? over('noData', 'all')
    : named('noData', clause.about);
};

const EXTREMES: readonly {
  readonly ask: OpenAsk;
  readonly said: RegExp;
  /** Words that compare, and need two items to do so. */
  readonly between: RegExp | null;
}[] = [
  {
    ask: 'dearest',
    said: /\b(?:dearest|costliest|priciest|most expensive|highest price|costs? (?:me )?most)\b/,
    between: /\b(?:dearer|more expensive|costs? more)\b/,
  },
  {
    ask: 'cheapest',
    said: /\b(?:cheapest|least expensive|lowest price|costs? (?:me )?least)\b/,
    between: /\b(?:cheaper|less expensive|costs? less)\b/,
  },
  {
    ask: 'mostUnits',
    said: /\bmost (?:of|units)\b|\b(?:have|got) most\b|\b(?:highest|largest|biggest) (?:quantity|number|count)\b/,
    between: null,
  },
];
const extreme: Reader = (clause) => {
  const found = EXTREMES.find(
    ({ said, between }) =>
      said.test(clause.plain) ||
      (between !== null && between.test(clause.plain) && ownRefs(clause).length > 1),
  );
  return found === undefined ? undefined : overItems(found.ask, clause);
};

const SIZE =
  /\b(?:sizes?|how (?:big|large|heavy)|weighs?|weight|how many (?:grams?|kilos?|kilograms?|litres?|ml))\b/;
const EACH_ITEM =
  /\b(?:each|every|all) (?:of )?(?:items?|things?|products?|them)\b|\bhow many of each\b|\b(?:items|things|products|everything|prices|sizes)\b/;
/** A fact of each item asked about: those named or said around it, or all of the bill. */
const factOf = (ask: OpenAsk, clause: Clause): ReplyQuestion =>
  !namesItem(clause) && EACH_ITEM.test(clause.plain)
    ? over(ask, scopeOf(clause))
    : named(ask, refsOf(clause));

const size: Reader = (clause) => (SIZE.test(clause.plain) ? factOf('size', clause) : undefined);

const TOGETHER =
  /\b(?:together|combined|in all|altogether|in total|total|sum of|add(?:ed)? up|come to|comes to)\b/;
/** What some of the items cost together. One item together is what all of it costs. */
const sum: Reader = (clause) => {
  const { plain } = clause;
  if (!TOGETHER.test(plain) || SIZE.test(plain) || HOW_MANY.test(plain)) return undefined;
  if (namesItem(clause)) {
    if (DISCOUNT.test(plain)) return undefined;
    const refs = ownRefs(clause);
    return named(refs.length > 1 ? 'sum' : 'linePrice', refs);
  }
  if (clause.about.length > 1 && pointsToItem(clause)) return named('sum', clause.about);
  const scope = scopeOf(clause);
  return scope !== 'all' && ITEM_NOUN.test(plain) && PRICE.test(plain)
    ? over('sum', scope)
    : undefined;
};

const UNIT_NOUN = /\b(?:units?|pieces?|packets?|packs)\b/;
const count: Reader = (clause) => {
  const { plain } = clause;
  if (!HOW_MANY.test(plain) || namesItem(clause)) return undefined;
  const items = ITEM_NOUN.test(plain);
  if (UNIT_NOUN.test(plain) || (items && /\b(?:in all|altogether|in total|total)\b/.test(plain))) {
    return over('unitCount', scopeOf(clause));
  }
  if (/\b(?:each|every)\b/.test(plain)) return undefined;
  const scope = scopeOf(clause);
  const described = scope !== 'all' && /\bhow many (?:are|were|have been|have)\b/.test(plain);
  return items || described ? over('itemCount', scope) : undefined;
};

const STATUS = [
  /\bstatus\b/,
  /\b(?:what|what's|how|how's|where|where's|is|has|have|did|was|any news)\b.*\brequests?\b/,
  /\b(?:has|have|did|is|are) (?:cashier|they|she|he)\b.*\b(?:approved?|accept(?:ed)?|agreed?|answer(?:ed)?|decided?|replied|reply|said|respond(?:ed)?|seen)\b/,
];
const status: Reader = ({ plain }) =>
  STATUS.some((said) => said.test(plain)) ? over('status', 'all') : undefined;

const CHANGES = [
  /\b(?:what|what's|has|have|did|is|was|anything|something|any|tell me|list)\b.*\b(?:changed?|changes|different)\b/,
  /\b(?:what|what's|anything|is there anything)\b.*\b(?:just (?:added|scanned|happened)|last (?:added|scanned|happened)|new)\b/,
  /\bwhat (?:was|did they|has been|have they) (?:just |last )?(?:scan|scanned|added|add)(?: (?:just now|last))?$/,
];
const changes: Reader = ({ plain }) =>
  CHANGES.some((said) => said.test(plain)) ? over('changes', 'all') : undefined;

const REPEATED = SCOPES[0]?.[1] ?? /$^/;
const several: Reader = (clause) => {
  if (!REPEATED.test(clause.plain)) return undefined;
  return namesItem(clause) ? named('quantity', ownRefs(clause)) : over('quantity', 'several');
};

const LISTING =
  /\b(?:list|read|go (?:through|over)|run through)\b|^name\b|\b(?:tell me|give me|show me|know) (?:about )?(?:everything|all items|items|what(?:'s| is| i have))\b/;
const WHICH = /\b(?:what|what's|which|anything)\b/;
const WHAT_IS_IN_BAG = new RegExp(
  `\\b(?:what|what's|which)\\b.*\\b${IN_BAG}\\b|\\b(?:what|which items?) (?:all )?(?:do i have|have i (?:got|bought)|did i (?:buy|get)|am i buying)$`,
);
const DISCOUNTED_ITEMS =
  /\b(?:discounted|reduced|on sale)\b|\bitems? (?:with|that have|that has|on) (?:discounts?|offers?|offer)\b/;
/** Items to be read out, and all that is told of them. */
const listed: Reader = (clause) => {
  const { plain } = clause;
  const listing = LISTING.test(plain);
  if (namesItem(clause)) {
    return listing && !DISCOUNT.test(plain) && !PRICE.test(plain)
      ? named('line', ownRefs(clause))
      : undefined;
  }
  if (!listing && !WHICH.test(plain)) return undefined;
  const scope = scopeOf(clause);
  switch (scope) {
    case 'removed':
    case 'store':
      return DISCOUNT.test(plain) || (!listing && PRICE.test(plain))
        ? undefined
        : over('line', scope);
    case 'discounted':
      return DISCOUNTED_ITEMS.test(plain) && (listing || /\b(?:discounted|reduced)\b/.test(plain))
        ? over('line', scope)
        : undefined;
    case 'offered':
      return undefined;
    default:
      if (TOTAL.test(plain)) return undefined;
      return listing || (WHAT_IS_IN_BAG.test(plain) && !PRICE.test(plain) && !HOW_MANY.test(plain))
        ? over('line', 'all')
        : undefined;
  }
};

/*
 * A question about discounts points back to an earlier item when "it", "this", "that", "this one",
 * "this item", "the same one" or the like:
 *
 *   - ends the sentence after on, for or with ("a discount on it?", "any offer for that one
 *     please"); or
 *   - is what has the discount ("does it have", "has it got", "is that on offer", "its discount").
 *
 * Anything else is about every discount, and so is a sentence that names the whole bill. In doubt
 * the rule leans that way: that answer is true too. So it misses some that do point back ("is it
 * still on offer", "what about that, any discounts"), and plurals ("on any of them") never do. It
 * reads words, not meaning: an "it" that stands for the bill in "does it have any discounts" is
 * taken for the item.
 */
const AFTER_PREPOSITION =
  /\b(?:on|for|with) (?:it|(?:this|that)(?: one| item)?|the same one)(?:,? (?:too|as well|at all|please|now|today))*\s*[.?!]*\s*$/;
const AS_SUBJECT =
  /\b(?:does|did|has|is|was|will|would|can) (?:it|(?:this|that)(?: one| item)?|the same one) (?:have|get|got|come|qualify|discounted|reduced|on (?:offer|sale|discount))\b|\bits discount\b/;
const WHOLE_BILL = /\b(?:bill|basket|cart|total|order|everything)\b/;

/** Whether a question about discounts points back to an item said earlier. */
const pointsBack = ({ text }: Clause): boolean =>
  !WHOLE_BILL.test(text) && (AFTER_PREPOSITION.test(text) || AS_SUBJECT.test(text));

const SAVED = /\b(?:save|saved|saving|discounted|reduced)\b/;
/** The discount of the items named or pointed back to, or else every discount. */
const discount: Reader = (clause) => {
  if (!DISCOUNT.test(clause.plain) && !SAVED.test(clause.plain)) return undefined;
  const refs = namesItem(clause) ? ownRefs(clause) : pointsBack(clause) ? clause.back : [];
  return refs.length > 0 ? named('discount', refs) : over('discount', 'all');
};

const AMOUNT_DUE =
  /\bhow much (?:do i (?:owe|have to pay|need to pay|pay)|will i pay|am i paying|is (?:whole )?bill)\b|\b(?:how much|what)\b.*\b(?:everything|it all)\b.*\b(?:cost|costs|come to)\b/;
const total: Reader = (clause) =>
  TOTAL.test(clause.plain) || (AMOUNT_DUE.test(clause.plain) && !namesItem(clause))
    ? over('total', 'all')
    : undefined;

const UNIT_PRICE = /\b(?:each|per|unit|one of|single|apiece)\b/;
const price: Reader = (clause) => {
  if (!PRICE.test(clause.plain)) return undefined;
  const refs = refsOf(clause);
  const inStore = refs.length > 0 && refs.every(isStoreRef);
  return factOf(UNIT_PRICE.test(clause.text) || inStore ? 'unitPrice' : 'linePrice', clause);
};

const quantity: Reader = (clause) =>
  /\b(?:how many|quantity)\b/.test(clause.plain) ? factOf('quantity', clause) : undefined;

const ON_BILL = [
  /\b(?:is|are) there (?:any |still )?#/,
  /\b(?:do i (?:still |also )?have|have i got) (?:any )?#/,
  /\b(?:is|are|was|were) (?:#|it) (?:already )?(?:there|included|missing|gone|scanned|added|removed|deleted|taken)\b/,
  /\b(?:did|have|has) (?:they|cashier|someone|he|she)\b.*\b(?:scan(?:ned)?|add(?:ed)?|include[d]?|removed?|deleted?|(?:take|taken|took)\b.*\b(?:off|out|away))\b/,
  /\b(?:did|have) (?:you|i|we)\b.*\b(?:scan(?:ned)?|add(?:ed)?|buy|bought|include[d]?)\b/,
];
const WHETHER_IN_BAG = new RegExp(`\\b(?:is|are|was|were|isn't|aren't)\\b.*\\b${IN_BAG}\\b`);
const isAboutItem = (clause: Clause): boolean =>
  namesItem(clause) || (pointsToItem(clause) && clause.about.length > 0);

/**
 * "Don't take it off", "don't change the price of it": nothing is wanted, and the caller is told
 * whether the item is on the bill, as after a report. Words about a discount stay a question about it.
 */
const leftAsItIs: Reader = (clause) =>
  isForbidding(clause) && isAboutItem(clause) && !DISCOUNT.test(clause.plain)
    ? named('onBill', refsOf(clause))
    : undefined;

/**
 * Whether an item is on the bill, which is also what a report and a negation come to. An item that no
 * list has is asked about without one.
 */
const onBill: Reader = (clause) => {
  const { plain } = clause;
  const about = isAboutItem(clause);
  const told = isReport(clause) || isNegated(clause);
  if (about && (told || ON_BILL.some((said) => said.test(plain)))) {
    return named('onBill', refsOf(clause));
  }
  if (!WHETHER_IN_BAG.test(plain) || WHICH.test(plain)) return undefined;
  return named('onBill', about ? refsOf(clause) : []);
};

const ABOUT_ITEM =
  /\b(?:tell me|say|know|hear|details?|information)\b.*\b(?:about|of|on) (?:#|it$)/;
const itemLine: Reader = (clause) =>
  ABOUT_ITEM.test(clause.plain) ? named('line', refsOf(clause)) : undefined;

const READERS: readonly Reader[] = [
  leftAsItIs,
  totalBeforeDiscounts,
  offer,
  wouldBe,
  discountsTotal,
  noData,
  extreme,
  size,
  sum,
  several,
  count,
  status,
  changes,
  listed,
  discount,
  total,
  price,
  quantity,
  onBill,
  itemLine,
];

/** The question a part of a sentence asks, or undefined when it asks none that the rules know. */
export function questionIn(clause: Clause): ReplyQuestion | undefined {
  for (const read of READERS) {
    const question = read(clause);
    if (question !== undefined) return question;
  }
  return undefined;
}
