import { MAX_QUANTITY } from '@hear-my-cart/contracts';

import { MAY_BE_RUPEES, cuesOf } from './amounts.js';
import { SO_OFTEN, itemOfTopic, itemsNamed } from './cashier.js';
import { ASKING_WORDS, PEOPLE } from './clauses.js';
import type { ItemId } from './items.js';
import type { Reference } from './refs.js';
import { DETERMINERS, GAPS, holds, isNumber, pastLeadIns, set } from './sentence-words.js';
import type { Part } from './sentence.js';
import type { Sentence, Shelf } from './tasks.js';
import { stem } from './words.js';

/*
 * Questions that a reply proposes as a request to ask the cashier a question about an item.
 *
 * The rule: words that are only a question are answered as one. The caller asked the call, and nobody
 * asked for the cashier. How many there are of an item, and why there are so many, is answered with
 * the quantity on the register; any other such question is one that the call has no data for, and its
 * answer offers to ask the cashier. A request for the cashier stays what the words ask for when
 * they hold anything beside a question, name a person who could be asked, or ask to ask, call or
 * check. In doubt they do: then the caller is asked to confirm a request, and loses nothing.
 *
 * No item is ever put in the place of the proposed one. Where neither the words nor what the call
 * remembers bear it out, the question is about no item yet, and the caller is asked which.
 */

/* ------------------------------------------------------------------------------------------ *
 * Whether the words are only a question
 * ------------------------------------------------------------------------------------------ */

/** People who could be asked, beside those of `PEOPLE`. */
const OTHER_PEOPLE = set(
  ...['he', 'him', 'she', 'her', 'who', 'whom', 'whoever', 'attendant', 'supervisor', 'salesman'],
  ...['saleswoman', 'salesperson', 'clerk', 'owner', 'employee', 'worker', 'team', 'human'],
);
/** "They" are things after these: "are they fresh", "how long do they last". */
const BEFORE_THINGS = set('are', 'were', 'do');
/** Words that may want somebody asked, called or sent to look: "can I ask", "I need help with". */
const SEEKING =
  /\b(?:ask|call|check|confirm|verif|enquir|inquir|speak|talk|help|assist|consult|contact|request|quer|question|answer)/u;
/** The same with the word after them: "see if it is fresh", "find out", "have a look at it". */
const LOOKING = new RegExp(
  `\\b(?:see|find|look) (?:out|at|into|up|over|for|to|if|whether|${[...ASKING_WORDS].join('|')})\\b`,
  'u',
);
/** "I want to know if it is strong" says that something is to be found out, and not by whom. */
const WANTS_TO_KNOW = /\b(?:want|need|like|love|wish) to (?:know|hear|learn|understand)\b/u;

const TELLING = set('tell', 'know');

/** True when a word is for a person who could be asked: "the cashier", "anybody", "him". */
function isPerson(words: readonly string[], at: number): boolean {
  const word = (words[at] ?? '').replace(/'s?$/u, '');
  if (word === 'they') {
    return !BEFORE_THINGS.has(words[at - 1] ?? '') || words.some((one) => TELLING.has(one));
  }
  return [word, stem(word)].some((one) => PEOPLE.has(one) || OTHER_PEOPLE.has(one));
}

/**
 * True when somebody else than the call is to tell something. "Tell me" and "can you tell me" are
 * said to the call, and ask no more than the question after them does.
 */
const tellsOthers = (words: readonly string[]): boolean =>
  words.some((word, at) => {
    if (!word.startsWith('tell')) return false;
    const before = words.slice(0, at).filter((one) => !GAPS.has(one));
    const toTheCall = before.length === 0 || before.includes('you');
    return !toTheCall || !['me', 'us'].includes(words[at + 1] ?? '');
  });

/** True when the words of a part may want somebody to be asked, called or sent to look. */
const mayWantSomebody = ({ words }: Part): boolean =>
  words.some((_, at) => isPerson(words, at)) ||
  [SEEKING, LOOKING, WANTS_TO_KNOW].some((wish) => wish.test(words.join(' '))) ||
  tellsOthers(words);

/** Words that answer something, and are more than small words around a question. */
const ANSWERING = set('yes', 'yeah', 'yep', 'yup', 'no', 'nope', 'haan', 'nahi', 'nahin');

/** "Hello", "please", "sorry": words that say nothing by themselves. */
const isSmall = ({ kind, words }: Part): boolean =>
  kind === 'aside' &&
  !holds(words, ANSWERING) &&
  pastLeadIns(words).every((word) => GAPS.has(word));

/** Before a name, these wish for the thing: "a tea", "another bread". */
const WISHED_FOR = set('a', 'an', 'some', 'another', 'any', 'no');

/** True when a part only names an item, and no question names another: "the tea, is it strong?". */
const namesWhatIsAsked = (part: Part, questions: readonly Part[]): boolean =>
  part.kind === 'bare' &&
  !part.wished &&
  part.items.length > 0 &&
  part.words.every(
    (word) => part.naming.has(stem(word)) || word === 'about' || DETERMINERS.has(word),
  ) &&
  !part.words.some((word) => WISHED_FOR.has(word)) &&
  questions.every(({ items }) => items.length === 0 || items.some((id) => part.items.includes(id)));

/* ------------------------------------------------------------------------------------------ *
 * Whether a question asks how many there are
 * ------------------------------------------------------------------------------------------ */

/** The words that a question about how many may hold, beside a number and the item it counts. */
const AROUND_A_COUNT = set(
  ...GAPS,
  ...['why', 'how', 'come', 'many', 'so', 'too', 'that', 'this', 'these', 'those', 'it', 'they'],
  ...['them', 'there', 'here', 'the', 'my', 'our', 'of', 'is', 'are', 'was', 'were', 'do', 'does'],
  ...['did', 'has', 'have', 'had', 'been', 'got', 'i', 'we', 'you', 'say', 'says', 'show', 'shows'],
  ...['scan', 'scanned', 'count', 'counted', 'ring', 'rung', 'put', 'add', 'added', 'times', 'up'],
  ...['showing', 'buy', 'bought', 'billed', 'charged', 'am', 'being', 'exactly', 'altogether'],
);
/** Beside these a number may be a price: "why is the tea billed eighty", "billed double". */
const BILLED = set('billed', 'charged');
/** Where the call counts: "on my bill", "in the cart", "in total". */
const COUNTED_IN = set(
  ...['bill', 'cart', 'basket', 'trolley', 'bag', 'bags', 'list', 'register', 'till', 'system'],
  ...['screen', 'receipt', 'order', 'total', 'all', 'there', 'here'],
);
const WITHIN = set('in', 'on', 'at');
/** The verbs that open a question about a number that is said: "are there two coffees?". */
const ASKING_VERBS = set(
  ...['is', 'are', 'was', 'were', 'do', 'does', 'did', 'has', 'have', 'had'],
);

/** The words without those said to the call before its question: "can you tell me how many". */
function pastTheCall(given: readonly string[]): readonly string[] {
  const words = pastLeadIns(given);
  const said = /^(?:(?:can|could|would|will) you )?(?:(?:please|just) )*(?:tell|let) (?:me|us) /u;
  const text = `${words.join(' ')} `;
  const known = /^(?:do you|(?:can|may) i) know /u;
  const opening = said.exec(text)?.[0] ?? known.exec(text)?.[0];
  if (opening === undefined) return words;
  const rest = words.slice(opening.trim().split(' ').length);
  return ['know', 'if', 'whether'].includes(rest[0] ?? '') ? rest.slice(1) : rest;
}

/**
 * True when a question asks how many there are of one item, or why there are so many: "how many
 * coffees", "why two", "how come there are two", "why does it say two packets". What is counted must
 * be the item, its own unit, or nothing named. Words for anything else make it another question: the
 * grams in the tea, the days that the bread lasts, a price. Beside a word of billing only a number
 * right after "for", with no item before it, is how many: "why am I charged for two coffees". It
 * says one amount and no more: "why two I only bought one", said in one run, tells something too.
 */
function asksHowMany(part: Part, { nouns }: Sentence, shelf: Shelf): boolean {
  const words = pastTheCall(part.words);
  const [first = '', second = ''] = words;
  const opens =
    first === 'why' ||
    (first === 'how' && (second === 'come' || second === 'many')) ||
    ASKING_VERBS.has(first);
  if (!opens) return false;
  // "How many coffees do you have" may be about the shelves of the store.
  if (/\byou (?:have|got|do)\b/u.test(words.join(' '))) return false;
  const { amounts, price, money, discount } = cuesOf(part, nouns);
  if (price || money || discount) return false;
  const counts =
    (!ASKING_VERBS.has(first) && words.includes('many')) ||
    holds(words, SO_OFTEN) ||
    words.some((word, at) => isNumber(word) && words[at + 1] === 'times') ||
    amounts.some(({ article, negated, value }) => !article && !negated && value <= MAX_QUANTITY);
  if (!counts) return false;
  // "Many", "twice", a number of times and each number that counts something are one amount each.
  const said =
    amounts.filter(({ article }) => !article).length +
    words.filter(
      (word, at) =>
        word === 'many' || SO_OFTEN.has(word) || (isNumber(word) && words[at + 1] === 'times'),
    ).length;
  if (said > 1) return false;

  const fits = shelf.items.filter(({ id }) => part.items.includes(id));
  const ofItem = (word: string): boolean =>
    fits.some(({ names, units }) => names.has(stem(word)) || units.has(stem(word)));
  // "Why does it say eighty" is rather about a price, and "why twenty coffees" is not.
  const high = amounts.some(({ article, value }) => !article && value >= MAY_BE_RUPEES);
  const counted = words.some((word, at) => isNumber(word) && ofItem(words[at + 1] ?? ''));
  if (high && !counted) return false;
  const billed = holds(words, BILLED);
  const isBilledFor = (at: number): boolean =>
    /\bfor (?:(?:the|my|our|these|those) )?$/u.test(`${words.slice(0, at).join(' ')} `) &&
    !words.slice(0, at).some(ofItem);
  let place = -1;
  return words.every((word, at) => {
    if (at <= place) return true;
    if (word === 'for') return billed;
    if (WITHIN.has(word)) {
      place = words.findIndex((next, index) => index > at && !DETERMINERS.has(next));
      return COUNTED_IN.has(words[place] ?? '');
    }
    if (isNumber(word) && words[at + 1] !== 'times') {
      // "Why is the tea eighty" is rather about its price.
      return billed ? isBilledFor(at) : !ofItem(words[at - 1] ?? '');
    }
    if (billed && word.startsWith('double')) return false;
    return ofItem(word) || AROUND_A_COUNT.has(word) || SO_OFTEN.has(word) || isNumber(word);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The questions of a reply
 * ------------------------------------------------------------------------------------------ */

/** What else a reply holds beside the questions that it proposes as topics. */
export interface BesideQuestions {
  /** The items of its other requests, null for one that names none. */
  readonly requests: readonly (ItemId | null)[];
  /** How many questions it holds. */
  readonly questions: number;
  /** The items of those questions. */
  readonly askedAbout: readonly ItemId[];
  /** One of them asks how many there are: then the words for that may be its own. */
  readonly counts: boolean;
}

/** One proposed topic that is a question after all. */
export interface PlainQuestion {
  /** How many there are of the item, or what the call has no data for. */
  readonly ask: 'quantity' | 'noData';
  /** The item that the reply gave for it. */
  readonly proposed: ItemId | null;
  /** The part of the sentence that asks it. */
  readonly part: Part;
}

/** What the bill or the catalog tells: words for it are rather those of another question. */
const TOLD_OF = set(
  ...['much', 'many', 'price', 'prices', 'cost', 'costs', 'pay', 'total', 'size', 'bill'],
  ...['discount', 'discounts', 'offer', 'offers', 'deal', 'deals'],
);

/** The fit of words that are rather another question of the reply. */
const ANOTHERS = 5;

/**
 * How well a question of the words fits a proposed topic, the best first: one that names its item;
 * one that asks how many, when no other question of the reply does; one that names an item which no
 * other question of the reply is about; one that names nothing; any other. Last comes one that is
 * rather another question of the reply: it asks what the bill tells ("what is the total", "how much
 * is the tea") and names no item, or the item of such a question.
 */
function fitOf(part: Part, id: ItemId | null, counted: boolean, beside: BesideQuestions): number {
  const { items, words } = part;
  const taken = items.some((one) => beside.askedAbout.includes(one));
  const told = counted ? beside.counts : beside.questions > 0 && holds(words, TOLD_OF);
  if (told && (taken || items.length === 0)) return ANOTHERS;
  if (id !== null && items.includes(id)) return 0;
  if (counted && !beside.counts) return 1;
  if (items.length === 0) return 3;
  return taken ? 4 : 2;
}

/**
 * The proposed topics as the questions that the words ask, in the order asked, each about the item
 * proposed for it; null when the words are not only questions. Each takes the part of the sentence
 * that fits it best (`fitOf`), those whose item a question names before the others. A topic that finds
 * none left, or only words that another question of the reply answers already, asks nothing more.
 *
 * Beside a request of the words the question must be as clear: each request is one of the reply's,
 * and the question names its item, or is the only one.
 */
export function plainQuestions(
  sentence: Sentence,
  shelf: Shelf,
  proposed: readonly (ItemId | null)[],
  beside: BesideQuestions,
): readonly PlainQuestion[] | null {
  const { parts } = sentence;
  const questions = parts.filter(({ kind }) => kind === 'question');
  const asking = parts.filter(({ kind }) => kind === 'request');
  const onlyAsks = parts.every(
    (part) =>
      questions.includes(part) ||
      asking.includes(part) ||
      isSmall(part) ||
      namesWhatIsAsked(part, questions),
  );
  if (questions.length === 0 || !onlyAsks || parts.some(mayWantSomebody)) return null;
  if (asking.length > 0) {
    const taken = asking.every(
      ({ items }) =>
        items.length === 0 || items.some((id) => beside.requests.some((one) => one === id)),
    );
    const alone = questions.length === 1 && proposed.length === 1 && beside.questions === 0;
    const named = proposed.every((id) => id !== null && itemsNamed(sentence, shelf).includes(id));
    if (!taken || asking.length > beside.requests.length || !(alone || named)) return null;
  }

  const howMany = new Set(questions.filter((part) => asksHowMany(part, sentence, shelf)));
  const isNamed = (id: ItemId | null): boolean =>
    questions.some(({ items }) => id !== null && items.includes(id));
  const allAsked = beside.questions >= questions.length;
  let free = questions;
  const found: PlainQuestion[] = [];
  for (const id of proposed.toSorted((one, other) => +isNamed(other) - +isNamed(one))) {
    const fit = (part: Part): number => fitOf(part, id, howMany.has(part), beside);
    const [part] = free.toSorted((one, other) => fit(one) - fit(other));
    // The words hold no question for this topic: "what is the total", with the total asked as well.
    if (part === undefined || (allAsked && fit(part) === ANOTHERS)) continue;
    // A topic alone stands for every question about its item: "why two coffees, is it strong".
    const mine = questions.filter(
      ({ items }) => items.length === 0 || (id !== null && items.includes(id)),
    );
    const meant = proposed.length === 1 && beside.questions === 0 ? [part, ...mine] : [part];
    const ask = meant.every((one) => howMany.has(one)) ? 'quantity' : 'noData';
    free = free.filter((one) => one !== part);
    // The same topic twice is one: "is the tea strong, and is it fresh" has one answer.
    if (found.some((one) => one.ask === ask && one.proposed === id)) continue;
    found.push({ ask, proposed: id, part });
  }
  return found.toSorted((one, other) => parts.indexOf(one.part) - parts.indexOf(other.part));
}

/**
 * The item that such a question is about: the proposed one, when the words name it, and when it is the
 * one item that the call remembers and the words name none up to this question ("why two?"). After "is
 * the tea strong", "why two" may be about the tea. Null in every other case, also when the question
 * itself names another item, and never another item. A question without data tells no fact, so it is
 * about the proposed item also when the words only point at one, as for a topic (`itemOfTopic`). "Why
 * does it say two" as the first words of a call points at nothing that is known: no number is told.
 */
export function itemOfQuestion(
  sentence: Sentence,
  shelf: Shelf,
  { ask, proposed, part }: PlainQuestion,
  remembered: Reference,
): ItemId | null {
  if (proposed === null) return null;
  if (part.items.length > 0 && !part.items.includes(proposed)) return null;
  const soFar = sentence.parts.slice(0, sentence.parts.indexOf(part) + 1);
  const inMind =
    soFar.every(({ items }) => items.length === 0 || items.includes(proposed)) &&
    itemsNamed({ ...sentence, parts: soFar }, shelf).length === 0 &&
    remembered.kind === 'item' &&
    remembered.id === proposed;
  if (inMind) return proposed;
  if (ask === 'quantity') return itemsNamed(sentence, shelf).includes(proposed) ? proposed : null;
  const spokenOf = sentence.parts.flatMap(({ items }) => items);
  if (spokenOf.length > 0 && !spokenOf.includes(proposed)) return null;
  return itemOfTopic(sentence, shelf, proposed, remembered);
}

/**
 * The questions of the reply with one more among them, where its words stand. `total` is how many
 * there will be: when the words hold as many, its place among those is its place here. Otherwise it
 * comes after those about items named before it, before those about items named later, and behind as
 * many as there are questions before it in the words.
 */
export function inItsPlace<Asked extends { readonly ids: readonly ItemId[] }>(
  { parts }: Sentence,
  asked: readonly Asked[],
  question: Asked,
  part: Part,
  total: number,
): readonly Asked[] {
  const questions = parts.filter(({ kind }) => kind === 'question');
  if (questions.length === total) return asked.toSpliced(questions.indexOf(part), 0, question);
  const own = parts.indexOf(part);
  const places = asked.map(({ ids }) =>
    parts.findIndex(({ items }) => items.some((id) => ids.includes(id))),
  );
  const before = places.findLastIndex((place) => place >= 0 && place <= own) + 1;
  const later = places.findIndex((place) => place > own);
  const said = parts.slice(0, own).filter(({ kind }) => kind === 'question').length;
  const at = Math.min(Math.max(said, before), later < 0 ? asked.length : later);
  return asked.toSpliced(at, 0, question);
}
