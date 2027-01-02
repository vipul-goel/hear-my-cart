import type { IntentRef, RequestTopic } from '@hear-my-cart/contracts';

import type { ReplyRequest } from '../live/reply.js';
import {
  DAMAGED,
  FILLERS,
  isNegated,
  isQuestion,
  isReport,
  isWouldBe,
  pointsToItem,
  type Clause,
} from './clauses.js';
import { COUNT, UNITS, namedIn } from './items.js';
import { requestsIn } from './requests.js';

/*
 * The wishes for the cashier's help that a part of a sentence makes, by the closed list of topics.
 * The words of some topics are clear enough to be looked for before anything else. Those of the
 * others ("call someone", "do you have oat milk") are read only when the part holds no question and
 * no request that the other rules know.
 */

const PEOPLE = '(?:you|they|we|i|he|she|cashier|someone|somebody|anyone|anybody)';
const WISHING = `(?:can|could|may|would|will) ${PEOPLE}`;
/** A wish worded as a question: "can someone carry this?". */
const WISH = new RegExp(`^${FILLERS}${WISHING}\\b`);
/** Whether a part says or wishes something, and does not only ask. */
const isSaid = (clause: Clause): boolean => !isQuestion(clause) || WISH.test(clause.plain);
const namesItem = ({ mentions }: Clause): boolean => mentions.length > 0;

const IS_DAMAGED = new RegExp(`\\b${DAMAGED}\\b`);
const NOT_DAMAGED = /\b(?:not|isn't|aren't|never)\b/;
const EXCHANGED =
  /\b(?:different|fresh|better) (?:one\b|#)|\bnew one\b|\b(?:exchange|replace|swap)\b|\bchange (?:#|it|this|that) for\b/;
const isReplacement = (clause: Clause): boolean => {
  const damaged = IS_DAMAGED.test(clause.plain) && !NOT_DAMAGED.test(clause.plain);
  return isSaid(clause) && (damaged || EXCHANGED.test(clause.plain));
};

const PAYING =
  /\bpay(?:ing|ments?)?\b|\b(?:credit|debit) cards?\b|\b(?:take|accept) (?:cards?|cash|upi)\b/;
/** How much is to be paid is a question about the bill. */
const AMOUNT =
  /\b(?:how much|amount|total)\b|\bwhat (?:do|will|would|must|should) (?:i|we)\b.*\bpay\b(?! (?:by|with))|\bwhat (?:i|we) (?:have to|need to|must|will|should) pay\b/;
const isPayment = (clause: Clause): boolean =>
  PAYING.test(clause.plain) && !AMOUNT.test(clause.plain) && !namesItem(clause);

const RECEIPT = /\breceipts?\b|\binvoice\b|\bprint(?:ed)?\b.*\bbill\b/;

/** A bag to carry things in, and not the one that stands for the bill: "in my bag". */
const CARRIER_BAG =
  /\b(?:an?|some|any|carrier|shopping|paper|plastic|cloth|bigger|strong) bags?\b|\b(?:need|want|get|sell|have) bags\b/;
/** "Two bags" and "one more bag" can also be of the item that was spoken of last. */
const COUNTED_BAG = new RegExp(`\\b(?:${COUNT}|another|extra|more) bags?\\b`);
const BAG_WANTED = /\b(?:need|want|like|get|have|give|bring|buy|add|sell|there)\b/;
const OF_SOMETHING_ELSE = /\b(?:it|only|just)\b/;
const ASKS_FOR_BAG = new RegExp(
  `^${FILLERS}(?:do you (?:have|sell)|have you got|(?:is|are) there)\\b`,
);
const isBag = (clause: Clause): boolean => {
  const { text, plain, back } = clause;
  const bag = CARRIER_BAG.test(text) || (COUNTED_BAG.test(text) && back.length === 0);
  const wanted = BAG_WANTED.test(plain) && !OF_SOMETHING_ELSE.test(plain);
  const asked = isSaid(clause) || ASKS_FOR_BAG.test(plain);
  return bag && wanted && asked && !namesItem(clause);
};

const PACKING =
  /\bcarry\b(?! on\b)|\b(?:carrying|packing|bagging)\b|\b(?:help|you|they|someone|somebody|cashier|to) (?:me |us )?(?:to )?(?:pack|lift|load)\b(?! size)/;

/** Only when somebody is asked to wait: a bare "wait a minute" is said to the call itself. */
const WAIT =
  /\bplease wait\b|\bwait (?:for me |(?:an?|one) (?:moment|minute|second|bit) )please\b|\bwait for me\b|\b(?:ask|tell|have|can|could|would) (?:the )?(?:cashier|them|him|her|they|you|someone|somebody) (?:to )?(?:please )?(?:just )?wait\b/;

/** What is to be added, or asked for, in words that name no item of either list. */
const ADDED = new RegExp(
  `^${FILLERS}(?:${WISHING} |(?:(?:i|we) (?:want|need|would like) )?(?:(?:ask|tell|get) )?(?:cashier|them|someone|somebody|you) to )?add (.+)$`,
);
const SOLD = new RegExp(`^${FILLERS}(?:do you (?:have|sell|stock|keep)|have you got) (.+)$`);
const SMALL_WORDS = new RegExp(
  `\\b(?:${COUNT}|${UNITS}|an?|of|some|any|more|another|extra|also|too|to (?:bill|basket|cart)|now|for me)(?![a-z])`,
  'g',
);
/** Words that no product goes by, so that "add it up" and "do you have a minute" name none. */
const NO_PRODUCT =
  /\b(?:its?|that|this|them|these|those|ones?|everything|anything|something|nothing|all|else|items?|things?|products?|discounts?|offers?|deals?|savings?|totals?|bill|prices?|cost|size|quantity|number|requests?|questions?|time|minutes?|moment|idea|up|same|there|me|i|you|other)\b/;
/** Whether the words name something that neither list has: "add oat milk". */
function namesUnknown(wanted: RegExp, clause: Clause): boolean {
  if (namesItem(clause)) return false;
  const said = (wanted.exec(clause.plain)?.[1] ?? '').replace(SMALL_WORDS, ' ').trim();
  return said !== '' && !NO_PRODUCT.test(said);
}

const ABOUT_ITEM =
  /\b(?:ask|tell|call|talk|speak|question|problem|wrong)\b.*\b(?:about|with) (?:#|(?:it|this|that|item|one of)\b)/;
const STAFF =
  '(?:someone|somebody|anyone|anybody|cashier|manager|assistant|attendant|supervisor|staff|person|human)';
const TALK = new RegExp(
  [
    `\\b(?:talk|speak) (?:to|with) (?:\\S+ ){0,2}?${STAFF}\\b`,
    `\\b(?:call|get|fetch|send|bring|find|need|want) (?:\\S+ ){0,2}?${STAFF}\\b`,
    `\\b(?:ask|tell) (?:${STAFF}|them) (?:for|about)\\b`,
  ].join('|'),
);
const OPENING_HOURS =
  /\b(?:store|shop) (?:open|opens|close|closed|closes|closing)\b|\b(?:opening|closing) (?:hours|times?)\b/;

/*
 * What a person at the checkout can be asked and no other topic is for: where something in the store
 * is, a complaint, and help for a caller who is unwell or has lost something. The list is closed and
 * short, as every rule here: "tell me a joke" and the weather stay what the call cannot help with.
 * The words are looked for as they were said, since a place is told from a verb by its article:
 * "the exit".
 */
const PLACE =
  '(?:toilets?|washrooms?|restrooms?|bathrooms?|exit|entrance|lift|elevator|stairs|parking|atm|help desk|service desk)';
const IN_THE_STORE = new RegExp(`\\b(?:the|an?|any|nearest|your) (?:\\S+ )?${PLACE}(?![a-z])`);
const COMPLAINT = /\bcomplaints?\b|\bcomplain(?:ing)?\b|\bfeedback\b/;
const UNWELL =
  /\b(?:doctor|nurse|ambulance|first aid|medical help|emergency)\b|\b(?:feel|feeling|am|i'm) (?:not well|unwell|sick|ill|dizzy|faint)\b/;
const LOST =
  /\b(?:lost|dropped|forgot|forgotten) my (?:wallet|purse|phone|keys?|card|cane|stick|glasses)\b/;
/** "I have no complaint", "I don't need a doctor". */
const NOT_SO = /\b(?:no|don't|do not|never|nothing)\b|\bnot (?!well\b)/;
const OPENING_WORDS = new RegExp(`^${FILLERS}`);
function isForSomebody({ text, plain }: Clause): boolean {
  if (NOT_SO.test(plain.replace(OPENING_WORDS, ''))) return false;
  return IN_THE_STORE.test(text) || COMPLAINT.test(text) || UNWELL.test(text) || LOST.test(text);
}

interface TopicWords {
  readonly topic: RequestTopic;
  readonly holds: (clause: Clause) => boolean;
  /** Where its words stand, for a part that lists several wishes: "a bag and a receipt". */
  readonly mark?: RegExp;
}

const CLEAR: readonly TopicWords[] = [
  {
    topic: 'itemReplacement',
    holds: isReplacement,
    mark: new RegExp(`${IS_DAMAGED.source}|${EXCHANGED.source}`),
  },
  { topic: 'payment', holds: isPayment, mark: PAYING },
  { topic: 'receipt', holds: ({ plain }) => RECEIPT.test(plain), mark: RECEIPT },
  { topic: 'bag', holds: isBag, mark: /\bbags?\b/ },
  {
    topic: 'packingHelp',
    holds: (clause) => PACKING.test(clause.plain) && isSaid(clause),
    mark: PACKING,
  },
  { topic: 'wait', holds: (clause) => WAIT.test(clause.text) && !namesItem(clause), mark: WAIT },
  { topic: 'itemNotInStore', holds: (clause) => namesUnknown(ADDED, clause), mark: /\badd\b/ },
];

const LEFT_OVER: readonly TopicWords[] = [
  { topic: 'itemQuestion', holds: (clause) => ABOUT_ITEM.test(clause.plain) && isSaid(clause) },
  { topic: 'itemNotInStore', holds: (clause) => namesUnknown(SOLD, clause) },
  {
    topic: 'talk',
    holds: (clause) =>
      OPENING_HOURS.test(clause.plain) ||
      (TALK.test(clause.plain) && isSaid(clause)) ||
      isForSomebody(clause),
  },
];

/** The items a topic is about: those the words fit, or else the one they point back to. */
function itemsFor(topic: RequestTopic, clause: Clause): IntentRef[] {
  const named = namedIn(clause).flatMap(({ fits }) => fits);
  switch (topic) {
    case 'itemReplacement':
      return namesItem(clause) ? named : [...clause.back];
    case 'itemQuestion':
      return pointsToItem(clause) && !namesItem(clause) ? [...clause.back] : named;
    default:
      return [];
  }
}

/** Where a list of wishes goes on: "a bag, a receipt and help with packing". */
const NEXT_ENTRY = /,\s*(?:and\s+)?|\s+and\s+/g;

/** The entry of such a list in which a topic's words stand; the first when the part lists nothing. */
function entryOf({ text }: Clause, mark: RegExp | undefined): number {
  const at = mark === undefined ? -1 : text.search(mark);
  return at < 0 ? 0 : [...text.slice(0, at).matchAll(NEXT_ENTRY)].length;
}

/**
 * The topics whose words a part holds, in the order said. One entry of a list wishes for one thing:
 * the first topic of the table, as in a part that lists nothing. "I need a bag, a receipt and help
 * with packing" wishes for three.
 */
function topicsAmong(topics: readonly TopicWords[], clause: Clause): readonly ReplyRequest[] {
  if (isNegated(clause) || isReport(clause) || isWouldBe(clause)) return [];
  const byEntry = new Map<number, RequestTopic>();
  for (const { topic, holds, mark } of topics) {
    const entry = entryOf(clause, mark);
    if (!byEntry.has(entry) && holds(clause)) byEntry.set(entry, topic);
  }
  return [...byEntry]
    .toSorted(([one], [other]) => one - other)
    .map(([, topic]) => ({ do: 'callCashier', topic, items: itemsFor(topic, clause), number: 0 }));
}

/** "Ask them to": the people who are asked, and no items. */
const ASKED_PEOPLE = /\b(?:ask|tell|get|have) them\b/g;

/** Whether a part changes an item: "take the tea off the receipt", "add it to the receipt". */
function changesItem(clause: Clause): boolean {
  const pointing = { ...clause, plain: clause.plain.replace(ASKED_PEOPLE, '') };
  if (!namesItem(clause) && !pointsToItem(pointing)) return false;
  const requests = requestsIn(clause);
  return requests !== 'unclear' && requests.length > 0;
}

/**
 * The topics whose words are clear by themselves, in the order said. A change of an item goes before
 * them, except where another one of it is wanted in its place.
 */
export const clearTopicsIn = (clause: Clause): readonly ReplyRequest[] =>
  !EXCHANGED.test(clause.plain) && changesItem(clause) ? [] : topicsAmong(CLEAR, clause);

/** The topic of a part that holds no question and no other request. */
export const topicIn = (clause: Clause): ReplyRequest | undefined =>
  topicsAmong(LEFT_OVER, clause)[0];
