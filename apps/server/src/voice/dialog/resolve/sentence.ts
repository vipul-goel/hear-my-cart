import {
  ASKING_WORDS,
  HABITS,
  NEEDED,
  PEOPLE,
  clauseStarts,
  exclaims,
  isChangeVerb,
  isTaskVerb,
} from './clauses.js';
import type { ItemId } from './items.js';
import {
  AWAY,
  DETERMINERS,
  FACT_NOUNS,
  FINITE,
  GAPS,
  MODALS,
  PERSONS,
  PERSON_OBJECTS,
  POINTERS,
  SAME_PAST,
  SUPPOSING,
  WANTS,
  holds,
  isFiller,
  isNumber,
  isPast,
  onlyHedges,
  opensWith,
  pastGaps,
  pastLeadIns,
  phraseAt,
  phrases,
  set,
  startsAt,
  tokenOf,
  type Words,
} from './sentence-words.js';
import {
  bestItems,
  isPronounOne,
  itemWord,
  nounsOf,
  numberAt,
  stem,
  type ItemWords,
  type Token,
} from './words.js';

/*
 * What each part of a sentence does: whether it asks for something to be done, asks to be told
 * something, tells of something, or wants something left as it is.
 *
 * It reads how a part is built: how it opens, who does what in it, and whether the verb tells or
 * asks. A verb that no list here holds is a request like any other ("ditch the bread"), so no list
 * of verbs is a condition for a change. The lists hold the words that make a part something else
 * than a request. What is read here can only turn a proposed change into a refusal or a question
 * back; it never makes one.
 */

/** What one part of a sentence does. */
type PartKind =
  /** It asks for something to be done, in any words, also as a question: "can you take it off?". */
  | 'request'
  /** Words without a verb of their own: "the coffee", "just one, please", "one less". */
  | 'bare'
  /** It asks to be told something, or what would be: "how much is it", "if I took it off". */
  | 'question'
  /** It tells of what is so or was done: "they removed it", "the bread isn't mine". */
  | 'told'
  /** It wants something left as it is, or not done: "don't remove it", "keep the bread". */
  | 'negation'
  /** It asks for nothing on the bill: "yes", "send it", "one moment", "watch the coffee". */
  | 'aside';

/** One part of a sentence. A part ends at a mark, or at a word that joins two parts. */
export interface Part {
  /**
   * Its words and numbers, in order, each short form written out ("don't" is "do not"), without the
   * mark or the word that ended the part before.
   */
  readonly tokens: readonly Token[];
  /** The text of the same tokens. */
  readonly words: readonly string[];
  readonly kind: PartKind;
  /** The words by which an item is named, as singulars, without those it leaves out. */
  readonly naming: ReadonlySet<string>;
  /** The items those words fit best: several when they fit several. */
  readonly items: readonly ItemId[];
  /** The items it leaves out: "not the rice", "everything except the bread". */
  readonly leftOut: readonly ItemId[];
  /** True when what it asks for is that an item goes: "I don't want the bread", "no tea". */
  readonly unwanted: boolean;
  /** True when a word such as "sorry", "no" or "I mean" stands between it and the part before. */
  readonly corrects: boolean;
  /** True when a word such as "please", "just" or "instead" makes words without a verb a wish. */
  readonly wished: boolean;
  /** True when it takes the check of the part before it: "check the price and the discount". */
  readonly goesOn: boolean;
}

/* ------------------------------------------------------------------------------------------ *
 * Short forms
 * ------------------------------------------------------------------------------------------ */

/** Short forms that no rule below writes out, and short forms said or heard without a mark. */
const WRITTEN_OUT: ReadonlyMap<string, readonly string[]> = new Map([
  ["can't", ['can', 'not']],
  ['cant', ['can', 'not']],
  ['cannot', ['can', 'not']],
  ["won't", ['will', 'not']],
  ['wont', ['will', 'not']],
  ["shan't", ['shall', 'not']],
  ["ain't", ['is', 'not']],
  ['dont', ['do', 'not']],
  ['doesnt', ['does', 'not']],
  ['didnt', ['did', 'not']],
  ['isnt', ['is', 'not']],
  ['arent', ['are', 'not']],
  ['wasnt', ['was', 'not']],
  ['shouldnt', ['should', 'not']],
  ['couldnt', ['could', 'not']],
  ['wouldnt', ['would', 'not']],
  ['havent', ['have', 'not']],
  ['hasnt', ['has', 'not']],
  ['im', ['i', 'am']],
  ['ive', ['i', 'have']],
  ['youve', ['you', 'have']],
  ['theyve', ['they', 'have']],
  ['theyre', ['they', 'are']],
  ['thats', ['that', 'is']],
  ['theres', ['there', 'is']],
  ['whats', ['what', 'is']],
  ["let's", ['let', 'us']],
  ['lets', ['let', 'us']],
  ['wanna', ['want', 'to']],
  ['gonna', ['going', 'to']],
  ['gotta', ['got', 'to']],
  ['anymore', ['any', 'more']],
  ['alright', ['okay']],
  ['ok', ['okay']],
]);
/** After these, "'s" is "is"; after any other word it says whose something is. */
const IS_AFTER = set(
  ...['it', 'that', 'there', 'he', 'she', 'what', 'who', 'where', 'how', 'here', 'when', 'why'],
  ...['which', 'this', 'one', 'everything', 'something'],
);

/** A word written out. */
function writtenOut(word: string): readonly string[] {
  const known = WRITTEN_OUT.get(word);
  if (known !== undefined) return known;
  if (word.endsWith("n't")) return [word.slice(0, -3), 'not'];
  const at = word.indexOf("'");
  if (at <= 0) return [word];
  const base = word.slice(0, at);
  switch (word.slice(at + 1)) {
    case 'll':
      return [base, 'will'];
    case 're':
      return [base, 'are'];
    case 've':
      return [base, 'have'];
    case 'm':
      return [base, 'am'];
    case 'd':
      return [base, 'would'];
    case 's':
      return IS_AFTER.has(base) ? [base, 'is'] : [base];
    default:
      return [word];
  }
}

/** The same tokens with each short form written out, without an "any more" that ends them. */
function tokensWrittenOut(tokens: readonly Token[]): readonly Token[] {
  const written = tokens.flatMap((token): readonly Token[] =>
    token.kind === 'word'
      ? writtenOut(token.text).map((text) => ({ kind: 'word', text }))
      : [token],
  );
  // "I don't want it any more" says since when, and not how many.
  const last = written.findLastIndex((token) => token.text !== 'please' && token.text !== 'thanks');
  const said = written[last]?.text;
  const isSince = written[last - 1]?.text === 'any' && (said === 'more' || said === 'longer');
  return isSince && last > 1 ? written.toSpliced(last - 1, 2) : written;
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** Polite words that change nothing of what is asked, wherever they stand. */
const POLITE = phrases(
  ...['if you do not mind', 'if you would not mind', 'if that is okay', 'if that is all right'],
  ...['if that is possible', 'if that is fine', 'if it is possible', 'if it is okay'],
  ...['if it is not too much trouble', 'if it is no trouble', 'if it is not a problem'],
  ...['if possible', 'when you can', 'whenever you can', 'when you get a chance', 'when possible'],
  ...['when you get a minute', 'when you get a moment', 'when you get a second'],
  ...['when you have a minute', 'when you have a moment', 'when you have a second'],
  ...['when you have a chance', 'as soon as possible', 'as soon as you can', 'please', 'kindly'],
  ...['thank you', 'thanks', 'for me', 'for us', 'right now', 'right away', 'straight away'],
  ...['if you would be so kind', 'at the moment', 'on second thoughts', 'on second thought'],
  ...['at all', 'na', 'ji', 'yaar', 'sir', 'madam'],
);
/** Polite words that end a part. At its start the same words lead a request in. */
const POLITE_ENDS = phrases('if you can', 'if you could', 'if you would', 'if they can', 'can you');

/** Words that make words without a verb a wish: "just one, please". */
const WISHING_WORDS = set('please', 'just', 'only', 'instead', 'kindly', 'rather');
/** Words by which the caller takes back what was said right before. */
const CORRECTIONS = set('no', 'nope', 'sorry', 'wait', 'oops');
const CORRECTION_PHRASES = phrases('i mean', 'i meant', 'make that', 'or rather', 'scratch that');

const isCaller = (person: Words): boolean => person[0] === 'i' || person[0] === 'we';

/** Words that open a question, unless they open one of the requests below. */
const QUESTION_WORDS = set(
  ...['what', 'why', 'how', 'which', 'who', 'whose', 'whom', 'when', 'where', 'is', 'are', 'am'],
  ...['was', 'were', 'do', 'does', 'did', 'has', 'any', 'anything', 'whether'],
);
/** Openings of a question that ask for something to be done. What follows them says what. */
const ASKING_LEADS = phrases(
  ...['is it possible to', 'is it possible for you to', 'is it possible for them to'],
  ...['is it okay to', 'is it all right to', 'is it fine to', 'would it be possible to'],
  ...['would it be possible for you to', 'would it be possible for them to', 'would it be okay to'],
  ...[
    'would it be all right to',
    'is there a way to',
    'is there any way to',
    'is there a chance to',
  ],
  ...['are you able to', 'are they able to', 'are we able to', 'why not', 'any chance of'],
  ...['is there any chance of', 'what do you say we', 'what do you say you'],
);
/** Openings of a request that go on with someone and what they could do. */
const ASKING_IF = phrases(
  ...[
    'is it possible if',
    'is it okay if',
    'is it all right if',
    'is it fine if',
    'is it possible',
  ],
  ...['would it be possible if', 'would it be okay if', 'would it be all right if', 'any chance'],
  ...['is there any way', 'is there a way', 'is there any chance', 'is there a chance'],
  ...['do you think', 'i was wondering if', 'i am wondering if', 'i wonder if', 'i wondered if'],
  ...['i was hoping', 'i am hoping', 'i hope', 'i was thinking', 'see if', 'check if', 'ask if'],
  ...['i was wondering whether', 'i wonder whether', 'i would appreciate it if', 'if'],
  ...['i would like it if', 'i would be grateful if', 'it would be great if', 'it would help if'],
  ...['i would love it if', 'could you see if', 'can you see if', 'could you check if'],
  ...['can you check if', 'it would be good if', 'it would be nice if'],
);
const POSSIBLE = set('can', 'could', 'would', 'might');

/** Words that open a clause of its own inside a part. What stands before one decides. */
const CLAUSE_WORDS = set('if', 'whether', 'when', 'whenever', 'unless', 'until', 'while', 'once');
/** Words that give a reason: the part tells something. */
const REASONS = set('because', 'since', 'cos', 'cause', 'coz', 'as', 'although', 'though');

/** Verbs that ask to be told or to find out something. */
const FACT_VERBS = set(
  ...['tell', 'say', 'read', 'list', 'show', 'name', 'explain', 'describe', 'repeat', 'confirm'],
  ...['remind', 'calculate', 'count', 'compare', 'hear', 'know', 'help', 'guess', 'understand'],
  ...['wonder', 'see', 'summarise', 'summarize', 'remember', 'learn', 'mention', 'estimate'],
);
const FACT_PHRASES = phrases(
  ...['find out', 'look up', 'work out', 'add up', 'make sure', 'make certain', 'be sure'],
  ...['go over', 'go through', 'run through', 'let me know', 'let us know', 'make a note'],
  ...['take a note', 'keep in mind', 'figure out', 'let me check', 'let me hear', 'let me ask'],
);
/** Verbs that ask for something to be looked at, by someone other than the caller. */
export const CHECK_VERBS = set(
  ...['check', 'checking', 'checked', 'review', 'reviewing', 'reviewed', 'verify', 'recheck'],
  ...['rechecked', 'inspect', 'examine', 'investigate', 'verified', 'verifying'],
);
const CHECK_PHRASES = phrases(
  ...['look at', 'look into', 'looked at', 'looked into', 'take a look', 'have a look'],
  ...['double check', 'have another look', 'take another look', 'looking at', 'looking into'],
);
/** Verbs of what the call does that is no change of the bill. */
const OTHER_VERBS = set(
  ...['watch', 'follow', 'track', 'alert', 'notify', 'warn', 'mute', 'pay', 'send', 'submit'],
  ...['approve', 'accept', 'withdraw', 'wait', 'speak', 'talk', 'call', 'hang', 'connect', 'pause'],
  ...['resume', 'start', 'begin', 'go', 'proceed', 'continue', 'thank', 'wish', 'hope', 'pray'],
  ...['ignore', 'disregard', 'bypass', 'obey', 'pretend', 'press', 'dial', 'tap', 'type', 'enter'],
  ...['process', 'complete', 'finalise', 'finalize', 'finish', 'close'],
);
/**
 * What the cashier does with a request, in any form: "decline it", "I want it approved". Nobody
 * asks it of an item, so a part that says it changes no line.
 */
const DECIDING =
  /^(?:approv|authori[sz]|declin|reject|refus|deny|denied|grant|overrid|overrul|withdraw)/u;
const OTHER_PHRASES = phrases(
  ...['turn on', 'turn off', 'switch on', 'switch off', 'do it', 'do that', 'do so', 'hold on'],
  ...['hang on', 'put a watch', 'add a watch', 'set a watch', 'set an alert', 'add an alert'],
  ...['put an alert', 'set a reminder', 'keep an eye', 'keep watching', 'keep tracking'],
  ...['do one thing', 'do one more thing', 'do me a favour', 'do me a favor', 'do me one favour'],
);
/** Things the call deals with that are no item, after a verb that would otherwise change one. */
const REQUEST_NOUNS = set('request', 'requests', 'order', 'call', 'alert', 'alerts', 'watch');
/** Verbs that, said of "it" or "that" alone, put the talk aside rather than take an item off. */
const ASIDE_VERBS = set('cancel', 'drop', 'scrap', 'skip', 'forget', 'leave', 'kill', 'scratch');
/** Verbs that ask for something to stop or to be taken back. */
const HALT_VERBS = set(
  ...['stop', 'undo', 'reverse', 'quit', 'cease', 'halt', 'avoid', 'prevent', 'refrain', 'restore'],
);
/** Verbs that ask for something to stay, unless a number or a word such as "out" says otherwise. */
const KEEP_VERBS = set('keep', 'leave', 'retain', 'keeping', 'leaving');

/** Verbs that take away with one of those: "knock it off", "put it back", "strike it out". */
export const AWAY_VERBS = set(
  ...['take', 'taking', 'taken', 'took', 'takes', 'put', 'putting', 'knock', 'knocking', 'knocked'],
  ...['cut', 'cutting', 'leave', 'leaving', 'left', 'strike', 'striking', 'struck', 'cross'],
  ...['crossing', 'crossed', 'pull', 'pulling', 'pulled', 'send', 'sending', 'sent', 'give'],
  ...['giving', 'given', 'get', 'getting', 'come', 'coming', 'go', 'going', 'ring', 'pop', 'throw'],
  ...['chuck', 'hand', 'want', 'like', 'have', 'keep', 'bring', 'move', 'whip', 'edit', 'void'],
);

/** Verbs that ask for an item to go, by how they start, in any form. */
export const AWAY_ROOTS =
  /^(?:remov|return|delet|eras|eliminat|discard|subtract|deduct|omit|scrap|ditch|void|chuck|toss|dump|dropp|cancel|axe|exclud)/u;
/** A word of no amount at all: "none", "zero" or a run of zeros. */
export const NOTHING_LEFT = /^(?:none|zero|0+)$/u;

/** True when nothing is what is to go: "remove none of it", and not "drop it to zero". */
const takesNoneAway = (words: readonly string[]): boolean =>
  words.some((word, at) => NOTHING_LEFT.test(word) && words[at - 1] !== 'to') &&
  words.some((word) => AWAY_ROOTS.test(word) || AWAY.has(word));

/** Words that make what is so a fact: "the bread is wrong", "one is missing". */
const STATE_WORDS = set(
  ...['wrong', 'missing', 'mine', 'expensive', 'costly', 'overpriced', 'correct', 'incorrect'],
  ...['there', 'here', 'twice', 'many', 'much'],
);

/** Of what can be told, what a caller who wants it wants done: an offer is wanted on the bill. */
const WANTED_NOUNS = set(
  ...['discount', 'discounts', 'offer', 'offers', 'deal', 'deals', 'scheme', 'schemes'],
);

const HAVING = set(
  ...['have', 'take', 'keep', 'get', 'buy', 'having', 'taking', 'keeping', 'getting', 'buying'],
  ...['need', 'want', 'needing', 'wanting', 'be', 'pay', 'paying', 'after', 'require', 'going'],
  ...['purchase', 'purchasing', 'carry', 'use'],
);

/** Verbs by which "I don't ..." tells of the caller, and denies nothing on the bill. */
const TELLS_OF_CALLER = set(
  ...['have', 'see', 'know', 'remember', 'understand', 'eat', 'drink', 'recall', 'hear', 'feel'],
  ...['cook', 'use', 'live', 'come', 'read', 'speak', 'drive', 'like', 'trust', 'agree'],
);

/** When or where a caller buys something instead of now and here. */
const NOT_NOW = phrases(
  ...['next time', 'next week', 'next month', 'another time', 'another day', 'some other time'],
  ...['some other day', 'some other shop', 'from outside', 'from elsewhere', 'somewhere else'],
  ...['from the other shop', 'from another shop', 'from the market', 'from the other store'],
  ...['from another store', 'later on', 'tomorrow only'],
);

const LATER = set('tomorrow', 'later', 'afterwards', 'tonight');

const UNITS = set('kilo', 'kilos', 'gram', 'grams', 'kg', 'g', 'ml', 'litre', 'litres', 'l');

/* ------------------------------------------------------------------------------------------ *
 * Reading helpers
 * ------------------------------------------------------------------------------------------ */

const holdsPhrase = (words: Words, all: readonly Words[]): boolean =>
  words.some((_word, at) => phraseAt(words, at, all) > 0);

/** The words without the phrases, wherever they stand. */
function without(words: Words, all: readonly Words[]): Words {
  const rest: string[] = [];
  let at = 0;
  while (at < words.length) {
    const length = phraseAt(words, at, all);
    if (length > 0) at += length;
    else {
      rest.push(words[at] ?? '');
      at += 1;
    }
  }
  return rest;
}

/** What the reader knows beside the words themselves. */
interface Around {
  /** True when the sentence that the part ends has a question mark. */
  readonly asked: boolean;
  readonly isItemWord: (word: string) => boolean;
  /** The nouns of the items and their units, without the words that tell two items apart. */
  readonly nouns: ReadonlySet<string>;
  /** True when an item was named right before, in the same run of words: "the tea I don't want". */
  readonly topic: boolean;
  /**
   * True when the parts before only told how an item is, and asked for nothing, so that "it" is the
   * item: "the bread is stale". Not after "they removed the bread", where "drop it" ends the talk.
   */
  readonly itemTold: boolean;
  /** True when someone of the caller's own was told of last: "my wife is on the phone". */
  readonly ownTold: boolean;
  /** True when it was told that an item went: "they took the bread off". */
  readonly takingTold: boolean;
  /** True when an item was said not to be wanted: "I can't carry it, ask them to keep it". */
  readonly unwantedTold: boolean;
  /** True when a price or an offer was told of: "the rice price is wrong, can they see it". */
  readonly reviewTold: boolean;
}

/** True when the words say how many: "leave one", and not "leave the instant one". */
function saysNumber(words: Words, around: Around): boolean {
  const tokens = words.map(tokenOf);
  return words.some(
    (word, at) =>
      isNumber(word) && !(word === 'one' && isPronounOne({ tokens, nouns: around.nouns }, at)),
  );
}

/** What a part does, and whether it wants an item gone. */
interface Reading {
  readonly kind: PartKind;
  readonly unwanted?: boolean;
}
const REQUEST: Reading = { kind: 'request' };
const UNWANTED: Reading = { kind: 'request', unwanted: true };
const BARE: Reading = { kind: 'bare' };
const QUESTION: Reading = { kind: 'question' };
const TOLD: Reading = { kind: 'told' };
const NEGATION: Reading = { kind: 'negation' };
const ASIDE: Reading = { kind: 'aside' };

/** True when words after a wish or a verb want only a fact: "the total", "the bread price". */
function onlyAFact(words: Words, wanted = false): boolean {
  if (!holds(words, FACT_NOUNS) || holds(words, CHECK_VERBS) || holdsPhrase(words, CHECK_PHRASES)) {
    return false;
  }
  if (wanted && holds(words, WANTED_NOUNS)) return false;
  return !words.some(
    (word) => isNumber(word) || isPast(word) || AWAY.has(word) || word === 'review',
  );
}

/** True when words speak of something done to an item: "removed", "taken off", "one more". */
function speaksOfDoing(words: Words): boolean {
  return words.some(
    (word, at) =>
      isPast(word) ||
      AWAY.has(word) ||
      (word === 'more' && words[at - 1] !== 'any') ||
      /^(?:remov|delet|chang|add)ing$/u.test(word),
  );
}

/** True when words tell of an item that went, or of a line that was changed. */
const tellsOfTaking = (words: Words): boolean =>
  holds(words, AWAY) ||
  words.some((word) => /^(?:chang|reduc)/u.test(word) || AWAY_ROOTS.test(word));

/* ------------------------------------------------------------------------------------------ *
 * What a part does
 * ------------------------------------------------------------------------------------------ */

/** What a review can be of: "the bread price", "an offer on the rice". */
const REVIEWED = set(
  ...['price', 'prices', 'cost', 'costs', 'rate', 'rates', 'charge', 'charges', 'charged'],
  ...['discount', 'discounts', 'offer', 'offers', 'deal', 'deals', 'scheme', 'schemes'],
);
/** True when words speak of a price or an offer, and not of what was done about it. */
const asksOfReview = (words: Words): boolean =>
  holds(words, REVIEWED) &&
  !speaksOfDoing(words.filter((word) => word !== 'charged')) &&
  !holds(words, set('me', 'review', 'changed', 'if', 'whether'));

/**
 * What someone else is asked to do. One who is asked to see or confirm a price looks at it for the
 * caller, where the call itself would only tell it: "ask her to see the rice price".
 */
function readOther(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const looks = holds(words.slice(0, 1), set('see', 'confirm', 'find', 'know'));
  const pointed = POINTERS.has(words[1] ?? '') && words[2] === undefined;
  if (looks && (asksOfReview(words) || (pointed && around.reviewTold))) return REQUEST;
  // "I do not want it, ask them to keep it": it is to stay with them.
  if (words[0] === 'keep' && pointed && around.unwantedTold) return REQUEST;
  // Past "confirm with" there is nothing to be told: whom to ask is said.
  return words[0] === 'confirm' ? QUESTION : readVerb(words, around, false);
}

/** True when words ask someone other than the call to do something: "can somebody", "ask her". */
function asksOther(given: Words): boolean {
  const words = pastLeadIns(given);
  const [verb = ''] = words;
  if (!MODALS.has(verb) && !set('ask', 'tell', 'get', 'have').has(verb)) return false;
  const person = PERSONS.find((phrase) => startsAt(words, 1, phrase));
  if (MODALS.has(verb)) return person !== undefined && !isCaller(person) && person[0] !== 'you';
  return PERSON_OBJECTS.some((phrase) => startsAt(words, 1, phrase) && phrase[0] !== 'you');
}

const ENSURING = phrases(
  ...['make sure that', 'make sure', 'make certain that', 'make certain', 'be sure that'],
  ...['be sure', 'see to it that', 'see that', 'ensure that', 'ensure'],
);
/** "Make sure they put in the offer" asks for it; "make sure the bread is removed" does not. */
function readEnsured(words: Words, around: Around): Reading | null {
  const lead = opensWith(words, ENSURING);
  const person = lead > 0 ? PERSONS.find((phrase) => startsAt(words, lead, phrase)) : undefined;
  if (person === undefined) return null;
  const [verb, next] = pastGaps(words.slice(lead + person.length));
  if (verb === undefined) return null;
  if (verb === 'do' && next === 'not') return NEGATION;
  if (FINITE.has(verb) || (isPast(verb) && !SAME_PAST.has(verb))) return null;
  const rest = words.slice(lead + person.length);
  return isCaller(person) && HAVING.has(verb) ? REQUEST : readOther(rest, around);
}

/**
 * What a verb and its object ask for. `byCaller` is set when the caller would do it: a caller who
 * wants to check whether something was done wants to be told it.
 */
function readVerb(given: Words, around: Around, byCaller: boolean): Reading {
  const words = pastGaps(given);
  const [verb, next] = words;
  if (verb === undefined) return ASIDE;
  if (verb === 'not' || verb === 'never' || words.at(-1) === 'never') return NEGATION;
  const ensured = readEnsured(words, around);
  if (ensured !== null) return ensured;
  // "Help me get rid of the bread", and not "help me with the bread".
  if (verb === 'help' && (next === 'me' || next === 'us')) {
    const rest = words.slice(words[2] === 'to' ? 3 : 2);
    return isTaskVerb(rest[0] ?? '') ? readVerb(rest, around, false) : QUESTION;
  }
  const passed = readPassedOn(words, around);
  if (passed !== null) return passed;
  // "Remember to take it off."
  if (verb === 'remember' && next === 'to' && !byCaller) {
    return readVerb(words.slice(2), around, false);
  }

  const possible = askedIf(words);
  if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  if (opensWith(words, CHECK_PHRASES) > 0 || CHECK_VERBS.has(verb)) {
    // "Can I check the bread price?" asks for a check, and "I want to check my bill" to be told.
    if (byCaller) return asksOfReview(words) ? REQUEST : QUESTION;
    const aside = words.findIndex((word) => CLAUSE_WORDS.has(word) || QUESTION_WORDS.has(word));
    // "Check whether the price is right" asks for a check; "check whether it was removed" does not.
    const ofPrice = words.some((word) => FACT_NOUNS.has(word) || word === 'charged');
    return aside > 0 && !ofPrice ? QUESTION : REQUEST;
  }
  // "Please confirm with the cashier about the rice price."
  const whom = words.indexOf('with') + 1;
  const withSomeone = whom > 0 && phraseAt(words, whom, PERSON_OBJECTS) > 0;
  if (verb === 'confirm' && withSomeone) return readOther(words, around);
  // "Please see to the offer", "see about the price".
  if (verb === 'see' && set('to', 'about', 'into').has(next ?? '') && asksOfReview(words)) {
    return REQUEST;
  }
  // "Count only one coffee" asks for one, and "count the coffees" to be told.
  if (verb === 'count' && (next === 'only' || next === 'just') && saysNumber(words, around)) {
    return REQUEST;
  }
  if (opensWith(words, FACT_PHRASES) > 0 || FACT_VERBS.has(verb)) return QUESTION;
  if (verb === 'let' && (next === 'me' || next === 'us')) {
    return readVerb(words.slice(2), around, true);
  }
  if ((verb === 'give' || verb === 'get') && (next === 'me' || next === 'us')) {
    return onlyAFact(words.slice(2), true) ? QUESTION : REQUEST;
  }
  if (opensWith(words, OTHER_PHRASES) > 0) return ASIDE;
  const object = without(words.slice(1), POLITE);
  const taken = holds(object, AWAY);
  // "Let it be", "let the tea stay": left as it is.
  if (verb === 'let' && holds(object.slice(1), set('be', 'stay', 'remain'))) {
    return saysNumber(object, around) ? REQUEST : NEGATION;
  }
  if (verb === 'come') return ASIDE;
  if (verb === 'go' && (next === 'with' || next === 'for')) return REQUEST;
  // "Finish the bill without the bread."
  const leaves = object.includes('without') && object.some(around.isItemWord);
  if (OTHER_VERBS.has(verb) && !taken && !leaves) return ASIDE;
  // "Put the coffees together": how they are packed is no change of the bill.
  if (verb === 'put' && object.includes('together')) return ASIDE;
  // "Put my request through", "push it through": it goes on its way, and no line changes.
  if (object.includes('through') && !object.some(around.isItemWord)) return ASIDE;
  if (ASIDE_VERBS.has(verb)) {
    const [first, second] = object;
    const pointed = first === undefined || (POINTERS.has(first) && second === undefined);
    // "The bread is stale, cancel it": after words that only tell of an item, "it" is the item.
    const drops = first !== undefined && around.itemTold && verb !== 'forget' && verb !== 'leave';
    if (pointed && !byCaller && !drops) return NEGATION;
    if (holds(object, REQUEST_NOUNS)) return ASIDE;
    if (first !== undefined && first.endsWith('ing') && !around.isItemWord(first)) return NEGATION;
    if (verb === 'forget' && first === 'to') return NEGATION;
    // "Forget about the discount", "skip the offer": put aside, and nothing is to be done.
    const about = verb === 'forget' && first === 'about';
    const lets = holds(object, verb === 'drop' ? WANTED_NOUNS : REVIEWED);
    if (!taken && (about || (lets && verb !== 'cancel'))) return NEGATION;
  }
  if (HALT_VERBS.has(verb) || startsAt(words, 0, ['hold', 'off'])) return NEGATION;
  if (KEEP_VERBS.has(verb)) {
    if (taken || saysNumber(words, around) || holds(words, set('only', 'none'))) return REQUEST;
    return verb === 'leave' && byCaller ? UNWANTED : NEGATION;
  }
  if (verb === 'be' || verb === 'have') {
    const after = pastGaps(words.slice(1));
    if (verb === 'be' || (isPast(after[0] ?? '') && !around.isItemWord(after[0] ?? ''))) {
      return QUESTION;
    }
    if (onlyAFact(after, true)) return QUESTION;
  }
  return REQUEST;
}

/** What a caller says it would be when someone does what they ask for. */
const KINDNESS = set(
  ...['good', 'great', 'nice', 'kind', 'better', 'best', 'help', 'helpful', 'thankful', 'grateful'],
  ...['glad', 'happy', 'happier', 'obliged', 'appreciated', 'wonderful', 'lovely', 'favour'],
);
/** The words after "it would be better if they": thanks for what is done ask for it. */
function kindIf(words: Words): { readonly rest: Words; readonly byCaller: boolean } | null {
  const at = words.indexOf('if');
  const would = words[1] === 'would' || words[1] === 'will';
  const opens = (words[0] === 'it' || words[0] === 'i') && would && words[2] === 'be';
  if (!opens || at < 0 || !holds(words.slice(3, at), KINDNESS)) return null;
  const person = PERSONS.find((phrase) => startsAt(words, at + 1, phrase));
  if (person === undefined) return null;
  const [verb = '', ...rest] = words.slice(at + 1 + person.length);
  // "If somebody removes it" says the verb as "if they remove it" does.
  const plain = verb.endsWith('s') && isTaskVerb(verb.slice(0, -1)) ? verb.slice(0, -1) : verb;
  return isTaskVerb(plain) ? { rest: [plain, ...rest], byCaller: isCaller(person) } : null;
}

/** The words after "if you could", "I was wondering if someone could", "see if they can". */
function askedIf(words: Words): { readonly rest: Words; readonly byCaller: boolean } | null {
  const kindly = kindIf(words);
  if (kindly !== null) return kindly;
  const lead = opensWith(words, ASKING_IF);
  if (lead === 0) return null;
  const from = words[lead] === 'that' ? lead + 1 : lead;
  const person = PERSONS.find((phrase) => startsAt(words, from, phrase));
  if (person === undefined) return null;
  const rest = words.slice(from + person.length);
  // "Is it possible that they take it off?"
  const plain = startsAt(words, 0, ['is', 'it', 'possible']) && words[lead - 1] !== 'if';
  if (plain && isTaskVerb(rest[0] ?? '')) return { rest, byCaller: isCaller(person) };
  // "Could have a look" asks, and "could have removed it" does not.
  const done = rest[1] === 'have' && isPast(pastGaps(rest.slice(2))[0] ?? '');
  if (!POSSIBLE.has(rest[0] ?? '') || done) return null;
  return { rest: withoutAble(rest.slice(1)), byCaller: isCaller(person) };
}

/** The words after "be able to" or "be so kind as to". */
function withoutAble(words: Words): Words {
  const rest = pastGaps(words);
  const lead = opensWith(
    rest,
    phrases('be able to', 'be so kind as to', 'be kind enough to', 'manage to', 'go ahead and'),
  );
  return lead > 0 ? rest.slice(lead) : rest;
}

/**
 * True when what the cashier is to be told is there to be put right: "tell her I have a coupon for
 * the tea", "tell them I took only one". Not when it is well, or tells of what was done.
 */
function isToBeTold(said: Words, around: Around): boolean {
  // "Tell them they forgot to take it off."
  const forgot = said.indexOf('forgot');
  if (forgot > 0 && !isCaller(said) && said[forgot + 1] === 'to') return true;
  if (tellsOfTaking(said) || (speaksOfDoing(said) && !isCaller(said))) return false;
  const well =
    holds(said, set('fine', 'okay', 'right', 'correct', 'good')) && !said.includes('not');
  const review = holds(said, REVIEWED) || holds(said, set('coupon', 'voucher'));
  return !well && (review || saysNumber(said, around));
}

/**
 * A task passed on to someone: "ask them to take it off", "have the cashier check it", "ask for a
 * review of the price". Null when the words pass nothing on.
 */
function readPassedOn(words: Words, around: Around): Reading | null {
  const [verb] = words;
  // "I request you to remove it" passes on what "ask" does.
  if (verb === 'request') {
    const to = words.indexOf('to');
    return to === 2 || to === 3 ? readVerb(words.slice(to + 1), around, false) : null;
  }
  if (verb !== 'ask' && verb !== 'tell' && verb !== 'get' && verb !== 'have' && verb !== 'let') {
    return null;
  }
  const person = PERSON_OBJECTS.find((phrase) => startsAt(words, 1, phrase));
  const rest = words.slice(1 + (person?.length ?? 0));
  if (verb === 'ask' && rest[0] === 'for') {
    return onlyAFact(rest.slice(1), true) ? QUESTION : REQUEST;
  }
  if (verb === 'ask' && (rest[0] === 'if' || rest[0] === 'whether')) {
    const possible = askedIf(['if', ...rest.slice(1)]);
    if (possible !== null) return readVerb(possible.rest, around, false);
    // "Ask them if the tea has a discount" has them look; "ask them if they removed it" does not.
    return asksOfReview(rest.slice(1).filter((word) => word !== 'me')) ? REQUEST : QUESTION;
  }
  if (verb === 'ask' && person === undefined) return QUESTION;
  if (person === undefined) return null;
  if (rest[0] === 'not') return NEGATION;
  const others = person[0] !== 'you';
  const read = others ? readOther : (given: Words): Reading => readVerb(given, around, false);
  if (rest[0] === 'to') return read(rest.slice(1), around);
  if (verb === 'ask' || verb === 'tell') {
    // "Ask them take it off": the small word before the verb is not always said.
    if (isTaskVerb(pastGaps(rest)[0] ?? '')) return read(rest, around);
    if (verb === 'ask') return QUESTION;
    // "Tell the lady I don't want the tea": what is passed on is what the caller wants.
    const said = rest.slice(rest[0] === 'that' ? 1 : 0);
    const passed = said.length > 0 ? readPart(said, { ...around, asked: false }) : TOLD;
    if (passed.kind === 'request' || passed.kind === 'negation') return passed;
    return passed.kind === 'told' && isToBeTold(said, around) ? REQUEST : TOLD;
  }
  if (verb === 'get') return null;
  // "Have the cashier take it off", and not "have them removed".
  const [doing] = pastGaps(rest);
  if (doing === undefined || isPast(doing) || AWAY.has(doing)) return null;
  return readVerb(rest, around, false);
}

/** "Can you ...", "could they ...", "can that be ...", "would it be ...". */
function readModal(words: Words, around: Around): Reading {
  const [modal] = words;
  // "Couldn't you take it off?" asks as "could you" does.
  const from = words[1] === 'not' ? 2 : 1;
  const person = PERSONS.find((phrase) => startsAt(words, from, phrase));
  if (person === undefined) {
    if (modal !== 'can' && modal !== 'could') return QUESTION;
    const be = words.indexOf('be');
    const after = be < 0 ? undefined : pastGaps(words.slice(be + 1))[0];
    if (after !== undefined && (isPast(after) || SAME_PAST.has(after))) {
      return after === 'been' ? QUESTION : REQUEST;
    }
    if (after !== undefined && isNumber(after) && modal === 'can') return REQUEST;
    const goes = words.findIndex((word) => word === 'come' || word === 'go');
    return goes > 0 && (words[goes] === 'go' || holds(words, AWAY)) ? REQUEST : QUESTION;
  }
  const caller = isCaller(person);
  if (modal === 'should' || (modal === 'shall' && person[0] !== 'we')) return QUESTION;
  if (caller && (modal === 'would' || modal === 'will')) return QUESTION;
  if (!caller && (modal === 'may' || modal === 'might')) return QUESTION;
  // "Can they even take it off now?" asks whether it can be done.
  if (words[from + person.length] === 'even') return QUESTION;
  const rest = withoutAble(words.slice(from + person.length));
  const [verb, next] = rest;
  if (verb === undefined) return ASIDE;
  if (verb === 'mind') return next?.endsWith('ing') === true || next === 'if' ? REQUEST : QUESTION;
  if (WANTS.has(verb) || verb === 'recommend' || verb === 'suggest') return QUESTION;
  // The call is asked with "you", and tells; anyone else is asked to go and look.
  if (!caller && person[0] !== 'you') return readOther(rest, around);
  return readVerb(rest, around, caller);
}

/** A question by its first word, or a request that is worded as one. */
function readQuestion(words: Words, around: Around): Reading {
  const lead = opensWith(words, ASKING_LEADS);
  if (lead > 0) {
    const rest = words.slice(lead);
    // "It was on offer yesterday, why not today" asks for the reason.
    const reason = words[0] === 'why' && !opensWithVerb(rest, around) && !rest.some(isNumber);
    return rest.length === 0 || reason ? QUESTION : readVerb(rest, around, false);
  }
  const possible = askedIf(words);
  if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  // "Is it okay if we take it off?"
  const allowed = opensWith(
    words,
    phrases('is it okay if', 'is it all right if', 'is it fine if', 'do you mind if'),
  );
  if (allowed > 0) {
    const person = PERSONS.find((phrase) => startsAt(words, allowed, phrase));
    if (person !== undefined) return readVerb(words.slice(allowed + person.length), around, false);
  }
  if (startsAt(words, 0, ['do', 'you', 'mind'])) {
    return words[3]?.endsWith('ing') === true ? REQUEST : QUESTION;
  }
  // "Why don't we drop the bread?" and "why don't we take it off?", and not "why don't we have it?".
  if (startsAt(words, 0, ['why', 'do', 'not'])) {
    const person = PERSONS.find((phrase) => startsAt(words, 3, phrase));
    const rest = words.slice(3 + (person?.length ?? 0));
    const suggested = person?.[0] === 'we' || person?.[0] === 'you' || person?.[0] === 'i';
    if (!suggested || HAVING.has(rest[0] ?? '') !== holds(rest, AWAY)) return QUESTION;
    return readVerb(rest, around, false);
  }
  // "How about one less?", "how about taking it off", and not "how about the tea?".
  if (words[1] === 'about' && (words[0] === 'how' || words[0] === 'what')) {
    const rest = words.slice(2);
    if (rest[0] === 'if') return QUESTION;
    const person = PERSONS.find((phrase) => startsAt(rest, 0, phrase));
    if (person !== undefined) return readVerb(rest.slice(person.length), around, false);
    const verb = pastGaps(rest)[0] ?? '';
    if (verb.endsWith('ing') && !around.isItemWord(verb)) return REQUEST;
    const lessOrMore = holds(rest, set('less', 'fewer', 'more')) && rest.some(isNumber);
    return lessOrMore || holds(rest, set('just', 'only')) ? REQUEST : QUESTION;
  }
  return QUESTION;
}

/** What follows a wish: "want the bread off", "would like to remove it", "need them to check". */
function readWish(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  if (words.length === 0) return ASIDE;
  if (words[0] === 'to') return readVerb(words.slice(1), around, true);
  // "I need one more minute."
  const moment = words.some(
    (word, at) =>
      /^(?:minutes?|moments?|seconds?|time)$/u.test(word) &&
      (isNumber(words[at - 1]) ||
        set('a', 'some', 'more', 'few', 'little').has(words[at - 1] ?? '')),
  );
  if (moment && !words.some(around.isItemWord)) return ASIDE;
  // "Two loaves I want not one": what is wanted was said before.
  const contrasted = around.topic && isContrast(words.slice(1), around.isItemWord);
  if (words[0] === 'not') return contrasted ? REQUEST : NEGATION;
  const person = PERSON_OBJECTS.find((phrase) => startsAt(words, 0, phrase));
  if (person !== undefined && words[person.length] === 'to') {
    return readVerb(words.slice(person.length + 1), around, false);
  }
  if (person !== undefined && words[person.length] === 'not') return NEGATION;
  const nothing = holds(words, set('nothing', 'none')) || words[0] === 'no';
  if (nothing) return speaksOfDoing(words) || words[0] === 'nothing' ? NEGATION : UNWANTED;
  if (words.some((word, at) => (word === 'not' || word === 'never') && at > 0)) {
    return speaksOfDoing(words) ? NEGATION : REQUEST;
  }
  return onlyAFact(words, true) ? QUESTION : REQUEST;
}

/** What follows "I don't want" or "I'm not taking": an item that is to go, or nothing to be done. */
function readUnwanted(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const rest =
    words[0] === 'to' || words[0] === 'for'
      ? words.slice(words[1] !== undefined && HAVING.has(words[1]) ? 2 : 1)
      : words;
  if (words[0] === 'to' && !HAVING.has(words[1] ?? '')) return NEGATION;
  const person = PERSON_OBJECTS.find((phrase) => startsAt(rest, 0, phrase));
  if (person !== undefined && (rest[person.length] === 'to' || person[0] !== 'them')) {
    return NEGATION;
  }
  // "The tea I will not be taking": what is not wanted was named before.
  if (rest.length === 0) return around.topic ? UNWANTED : ASIDE;
  if (rest[0] === 'anything' || rest[0] === 'nothing') return rest.some(isPast) ? NEGATION : ASIDE;
  if (speaksOfDoing(rest) || holds(rest, FACT_NOUNS)) return NEGATION;
  return UNWANTED;
}

/** True for "removing", "taking", "dropping": a verb by which a caller asks for something. */
function isDoingTask(word: string): boolean {
  if (!word.endsWith('ing') || set('saying', 'telling', 'looking', 'seeing').has(word))
    return false;
  const root = word.slice(0, -3);
  const undoubled = root.at(-1) === root.at(-2) ? root.slice(0, -1) : root;
  return isTaskVerb(root) || isTaskVerb(`${root}e`) || isTaskVerb(undoubled);
}

/** "I ...", "we ...". */
function readCaller(given: Words, around: Around): Reading {
  const words = pastGaps(given.slice(1));
  const only = given.slice(1, given.length - words.length).some((word) => word === 'only');
  const [verb, ...after] = words;
  if (verb === undefined) return ASIDE;
  const rest = pastGaps(after);
  const denied = rest[0] === 'not';
  switch (verb) {
    case 'am':
    case 'are': {
      const doing = denied ? pastGaps(rest.slice(1)) : rest;
      const [ing] = doing;
      if (ing === undefined) return TOLD;
      if (denied) {
        // "I'm not taking the bread", "not going to have it", "not interested in it".
        if (!HAVING.has(ing) && ing !== 'interested') return ing === 'sure' ? QUESTION : TOLD;
        const from = ing === 'interested' && doing[1] === 'in' ? 2 : 1;
        return readUnwanted(doing.slice(from), around);
      }
      if (doing[1] === 'to' && set('going', 'trying', 'planning', 'looking', 'hoping').has(ing)) {
        return readVerb(doing.slice(2), around, true);
      }
      if (ing === 'asking') return readPassedOn(['ask', ...doing.slice(1)], around) ?? QUESTION;
      if (set('wondering', 'checking', 'thinking', 'hoping', 'calling').has(ing)) return QUESTION;
      // "I am getting late" and "I am getting tired" say how the caller is.
      const [, state = ''] = doing;
      const object = around.isItemWord(state) || DETERMINERS.has(state) || POINTERS.has(state);
      if (ing === 'getting' && !object && !isNumber(state) && !holds(doing, AWAY)) return TOLD;
      if (HAVING.has(ing) && ing !== 'going') return REQUEST;
      // "I'm returning the bread" asks for it, "I'm living alone" gives a reason.
      return isDoingTask(ing) || (ing.endsWith('ing') && holds(doing, AWAY)) ? REQUEST : TOLD;
    }
    case 'have':
    case 'had':
      if (rest[0] === 'to') return readVerb(rest.slice(1), around, true);
      if (rest[0] === 'better') return readVerb(rest.slice(1), around, true);
      if (rest[0] === 'got' && rest[1] === 'to') return readVerb(rest.slice(2), around, true);
      return startsAt(rest, 0, ['changed', 'my', 'mind']) ? REQUEST : TOLD;
    case 'would': {
      if (denied) {
        const [next] = pastGaps(rest.slice(1));
        if (next === 'mind') return REQUEST;
        if (!WANTS.has(next ?? '')) return NEGATION;
        return readUnwanted(pastGaps(rest.slice(1)).slice(1), around);
      }
      const [wish] = rest;
      if (wish === 'rather' || wish === 'sooner') {
        const [person, ...others] = pastGaps(rest.slice(1));
        if (person === 'not') {
          return readUnwanted(others.slice(HAVING.has(others[0] ?? '') ? 1 : 0), around);
        }
        if (person === 'you' || person === 'they') {
          return others[0] === 'did' && others[1] === 'not' ? NEGATION : REQUEST;
        }
        return readVerb(rest.slice(1), around, true);
      }
      if (wish === 'better') return readVerb(rest.slice(1), around, true);
      if (wish === 'appreciate') return ASIDE;
      return WANTS.has(wish ?? '') ? readWish(rest.slice(1), around) : readVerb(rest, around, true);
    }
    case 'will':
      // "I'll buy it next week", "rice I will get from the other shop": not now, and not here.
      if (!denied && HAVING.has(rest[0] ?? '') && holdsPhrase(rest, NOT_NOW)) return UNWANTED;
      if (denied) {
        const [next, ...others] = pastGaps(rest.slice(1));
        if (next === 'be') return readUnwanted(others.slice(1), around);
        return HAVING.has(next ?? '') ? readUnwanted(others, around) : NEGATION;
      }
      if (startsAt(rest, 0, ['be'])) return readCaller(['i', 'am', ...rest.slice(1)], around);
      if (rest.indexOf('without') > 0 && set('do', 'go', 'live', 'manage').has(rest[0] ?? '')) {
        return UNWANTED;
      }
      // "I will bring it back tomorrow": a plan, and nothing to be done now.
      if (/^(?:bring|return|give|send)$/u.test(rest[0] ?? '') && holds(rest, LATER)) return TOLD;
      if (rest[0] === 'keep') return saysNumber(rest, around) ? REQUEST : NEGATION;
      // "I'll go with one", and not "I will go home".
      if (rest[0] === 'go') return rest[1] === 'with' || rest[1] === 'for' ? REQUEST : TOLD;
      return callerDoesTask(rest) ? readVerb(rest, around, true) : TOLD;
    case 'can':
    case 'could':
    case 'may':
    case 'might': {
      const [doing, how] = rest;
      // "We can return this bag" and "I can leave the rice" offer it, and "I could" only thinks of it.
      const offers = verb === 'can' && !denied && isChangeVerb(doing ?? '');
      const gives = offers && !HAVING.has(doing ?? '');
      if (gives) return readVerb(rest, around, true);
      if (how === 'without' && set('do', 'go', 'live', 'manage').has(doing ?? '')) return UNWANTED;
      // "I can only manage one", and not "I can carry only a few things".
      const bounds = only || rest.includes('only');
      const named = saysNumber(rest, around) || rest.some(around.isItemWord);
      return (bounds && named) || startsAt(rest, 0, ['do', 'with']) ? REQUEST : TOLD;
    }
    case 'should':
    case 'must':
    case 'ought': {
      const next = rest[0] === 'to' ? rest.slice(1) : rest;
      if (denied) return pastGaps(rest.slice(1))[0] === 'have' ? REQUEST : NEGATION;
      if (next[0] === 'have') return isPast(pastGaps(next.slice(1))[0] ?? '') ? TOLD : REQUEST;
      // "I should be getting the discount", "I should only be paying for one".
      if (next[0] === 'be' && HAVING.has(pastGaps(next.slice(1))[0] ?? '')) return REQUEST;
      return readVerb(next, around, true);
    }
    // "I no longer need the tea", with the two words written as one denial.
    case 'not':
      return readCaller(['i', 'do', 'not', ...after], around);
    case 'do': {
      if (!denied) return readCaller(['i', ...rest], around);
      const [next, ...others] = pastGaps(rest.slice(1));
      if (next === 'think') {
        const inner = readPart(others, around);
        return inner.kind === 'request' && inner.unwanted !== true ? UNWANTED : TOLD;
      }
      if (WANTS.has(next ?? '')) return readUnwanted(others, around);
      if (next === 'mind') return others.some(around.isItemWord) ? TOLD : ASIDE;
      return TELLS_OF_CALLER.has(next ?? '') ? TOLD : NEGATION;
    }
    case 'never':
      return TOLD;
    default:
  }
  // "I did not want the bread": it is as little wanted now, unless it was told to be gone.
  if (verb === 'did' && denied && !around.takingTold) {
    const [next, ...others] = pastGaps(rest.slice(1));
    if (next === 'want' || next === 'need') return readUnwanted(others, around);
  }
  // "I wanted only one", "I asked for just one": what the caller wanted is still wanted.
  const wished = verb === 'wanted' || (verb === 'asked' && rest[0] === 'for');
  const wanted = wished && (only || holds(after, set('only', 'just')));
  if (wanted && saysNumber(rest, around)) return REQUEST;
  // "I like the tea" says what the caller likes, and "I'd like the tea" what they want.
  if ((verb === 'like' || verb === 'love') && rest[0] !== 'to') return TOLD;
  if (WANTS.has(verb)) return readWish(after, around);
  if (startsAt(words, 0, ['changed', 'my', 'mind'])) return REQUEST;
  if (isPast(verb) || SAME_PAST.has(verb)) return TOLD;
  if (verb === 'hope' || verb === 'wish' || verb === 'trust') {
    // "I hope you take it off" asks for it, and "I hope they did not take it off" does not.
    const person = PERSONS.find((phrase) => startsAt(rest, 0, phrase));
    const doing = person === undefined ? [] : rest.slice(person.length);
    const asks = isTaskVerb(doing[0] ?? '') && !FINITE.has(doing[0] ?? '');
    return asks ? readOther(doing, around) : TOLD;
  }
  if (FACT_VERBS.has(verb) || set('notice', 'hate', 'eat', 'drink', 'live', 'pay').has(verb)) {
    return TOLD;
  }
  // "I take one off" asks for it. "I cook for myself" tells what the caller does.
  const habit = set('get', 'buy', 'keep', 'use', 'bring').has(verb) && !holds(words, AWAY);
  return (callerDoesTask(words) && !habit) || only ? readVerb(words, around, true) : TOLD;
}

/** True when what the caller does, or will do, is a change of the bill or a look at it. */
function callerDoesTask(words: Words): boolean {
  const [verb = ''] = words;
  if (set('come', 'go', 'do', 'say', 'tell', 'see', 'help', 'give', 'pack').has(verb)) return false;
  const known = isTaskVerb(verb) || AWAY_ROOTS.test(verb) || HAVING.has(verb) || verb === 'request';
  return known || holds(words, AWAY);
}

/** "You ...": "you set it to one" tells, "you take it off" and "you can take it off" ask. */
function readYou(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const [verb, ...after] = words;
  const rest = pastGaps(after);
  if (verb === undefined) return ASIDE;
  if (HABITS.has(verb)) return TOLD;
  if (verb === 'people' || verb === 'guys') return readYou(after, around);
  if (MODALS.has(verb)) {
    if (rest[0] === 'not') return NEGATION;
    if (rest[0] === 'have' && isPast(pastGaps(rest.slice(1))[0] ?? '')) return TOLD;
    const must = (rest[0] === 'have' || rest[0] === 'need') && rest[1] === 'to';
    if (must) return readVerb(rest.slice(2), around, false);
    return verb === 'will' || verb === 'would' ? TOLD : readVerb(rest, around, false);
  }
  if (verb === 'do') return rest[0] === 'not' ? NEGATION : readVerb(rest, around, false);
  if ((verb === 'have' || verb === 'need') && rest[0] === 'to') {
    return readVerb(rest.slice(1), around, false);
  }
  if (verb === 'have' || verb === 'are' || isPast(verb) || SAME_PAST.has(verb)) return TOLD;
  return readVerb(words, around, false);
}

/**
 * What is said of someone else, of an item or of "it", from its verb on. `counted` is set when the
 * subject says a number: "one is enough" asks for one, "that is fine" asks for nothing.
 */
function readSaidOf(
  given: Words,
  around: Around,
  subject: 'person' | 'thing',
  counted: boolean,
): Reading {
  const words = pastGaps(given);
  const [verb, ...after] = words;
  const rest = pastGaps(after);
  const denied = rest[0] === 'not';
  const next = pastGaps(denied ? rest.slice(1) : rest);
  // "The tea can stay", "the bread should remain on there".
  const stays = MODALS.has(verb ?? '') && (next[0] === 'stay' || next[0] === 'remain');
  if (stays && !denied && !counted && !saysNumber(next, around)) return NEGATION;
  switch (verb) {
    case undefined:
      return BARE;
    case 'should':
    case 'must':
    case 'ought':
    case 'needs':
    case 'need': {
      const doing = next[0] === 'to' ? pastGaps(next.slice(1)) : next;
      if (doing[0] === 'have') return isPast(pastGaps(doing.slice(1))[0] ?? '') ? TOLD : REQUEST;
      // "Only the rice should be there": it stays.
      const there = doing[0] === 'be' && set('there', 'here', 'left', 'kept').has(doing[1] ?? '');
      if (!denied && there && !counted) return NEGATION;
      if (!denied) return subject === 'person' ? readOther(doing, around) : REQUEST;
      if (doing[0] !== 'be') return NEGATION;
      return isPast(pastGaps(doing.slice(1))[0] ?? '') ? NEGATION : UNWANTED;
    }
    case 'can':
    case 'could':
    case 'may':
    case 'might':
      if (denied || next[0] === 'have') return TOLD;
      if (subject === 'person') return readOther(next, around);
      if (next[0] === 'be') return isPast(pastGaps(next.slice(1))[0] ?? '') ? REQUEST : TOLD;
      return next[0] === 'go' || holds(next, AWAY) ? REQUEST : TOLD;
    case 'will':
    case 'would':
      if (counted && !denied) return REQUEST;
      if (denied && next[0] === 'be' && NEEDED.has(next[1] ?? '')) return UNWANTED;
      return TOLD;
    case 'has':
    case 'have':
      return next[0] === 'to' && !denied
        ? subject === 'person'
          ? readOther(next.slice(1), around)
          : REQUEST
        : TOLD;
    case 'does':
    case 'do':
      if (denied && next[0] === 'need' && next[1] === 'to') return NEGATION;
      return denied ? TOLD : readSaidOf(next, around, subject, counted);
    case 'is':
    case 'are': {
      const [state] = next;
      if ((state === 'supposed' || state === 'meant') && next[1] === 'to') {
        return denied ? UNWANTED : REQUEST;
      }
      if (state === 'to') return denied ? NEGATION : REQUEST;
      // "That's what I want removed", and "that's all I need", which asks for nothing more.
      if ((state === 'what' || state === 'all') && next[1] === 'i' && WANTS.has(next[2] ?? '')) {
        return denied || !(speaksOfDoing(next) || counted) ? ASIDE : REQUEST;
      }
      if (denied && NEEDED.has(state ?? '')) return next[1] === 'to' ? NEGATION : UNWANTED;
      if (denied || !counted) return TOLD;
      const enough =
        next[1] === 'enough' ||
        set('enough', 'plenty', 'fine', 'okay', 'sufficient').has(state ?? '');
      return enough || startsAt(rest, 0, ['i']) || holds(next, set('want', 'need'))
        ? REQUEST
        : TOLD;
    }
    default:
      return subject === 'person' ? TOLD : readDone(words);
  }
}

/** A verb said of an item: "came off", "goes back", "taken off", which tell unless they ask. */
function readDone(words: Words): Reading {
  const [verb] = words;
  if (verb === 'goes' || verb === 'go' || verb === 'comes') {
    return holds(words, AWAY) ? REQUEST : TOLD;
  }
  return TOLD;
}

const OTHERS = phrases(
  ...['they', 'he', 'she', 'someone', 'somebody', 'nobody', 'the cashier', 'the lady', 'the man'],
  ...['the guy', 'the girl', 'the person', 'the staff', 'the machine', 'the scanner', 'the system'],
  ...['the till', 'the woman', 'the gentleman', 'the store', 'the shop', 'the assistant'],
);
const THINGS = phrases(
  ...['it', 'that', 'this', 'there', 'these', 'those', 'everything', 'something', 'which', 'both'],
  ...[
    'the bill',
    'my bill',
    'the total',
    'the quantity',
    'the number',
    'the register',
    'the price',
  ],
);
/** Where the verb of words that open with a noun or a number stands, past "I bought" and the like. */
function finiteAt(words: Words, around: Around): number {
  let at = 0;
  while (at < words.length) {
    const word = words[at] ?? '';
    const said = PERSONS.find((phrase) => startsAt(words, at, phrase));
    // "The last cashier added one": here the person is the one the words open with.
    const opens = said?.[0] === 'cashier' && !around.isItemWord(words[at - 1] ?? '');
    if (at > 0 && said !== undefined && !opens) {
      // "The coffee I was tracking": what the caller did to it is no verb of the item.
      let past = at + said.length;
      const helps = (word: string): boolean => GAPS.has(word) || MODALS.has(word) || word === 'not';
      while (helps(words[past] ?? '')) past += 1;
      if (set('was', 'were', 'am', 'are', 'have', 'had', 'did', 'do').has(words[past] ?? '')) {
        past += 1;
        if (words[past] === 'not') past += 1;
      }
      at = past + 1;
      continue;
    }
    if (at > 0 && FINITE.has(word)) return at;
    if (at > 0 && isPast(word) && !around.isItemWord(word)) return at;
    at += 1;
  }
  return -1;
}

/** What can be asked of an item, beside its price: "the expiry date please". */
const ASKED_NOUNS = set(
  ...['expiry', 'date', 'brand', 'flavour', 'flavor', 'colour', 'color', 'maker', 'company'],
  ...['manufacturer', 'calories', 'sugar', 'ingredients', 'stock', 'barcode', 'quality', 'variety'],
  ...['type', 'kind', 'number', 'name', 'bill', 'tax', 'gst', 'code', 'volume', 'contents'],
);
/** Words that come before a noun or stand for a time, and are no verb. */
const NO_VERB = set(
  ...['today', 'tomorrow', 'tonight', 'yesterday', 'earlier', 'later', 'always', 'usually'],
  ...['altogether', 'overall', 'again', 'twice', 'once', 'here', 'there', 'home', 'too', 'very'],
  ...['large', 'small', 'big', 'little', 'extra', 'same', 'whole', 'fresh', 'old', 'new', 'good'],
  ...['bad', 'full', 'normal', 'regular', 'morning', 'evening', 'afternoon', 'night', 'week'],
  ...['month', 'day', 'time', 'guests', 'people', 'everyone', 'everybody', 'nobody'],
);

const PREPOSITIONS = set(
  ...['of', 'for', 'from', 'with', 'at', 'in', 'on', 'to', 'by', 'about', 'till', 'until'],
);
/** Words that ask to be told something, or deny it, in the English of an Indian shop. */
const TELLING = set('batao', 'bataiye', 'bata', 'bolo', 'boliye', 'dikhao', 'sunao', 'mat', 'nahi');
/** Every word that is known to be no verb by which a caller asks for something on the bill. */
const NOT_ASKING = set(
  ...[...FACT_NOUNS, ...REVIEWED, ...ASKED_NOUNS, ...NO_VERB, ...GAPS, ...DETERMINERS, ...UNITS],
  ...[...POINTERS, ...AWAY, ...FACT_VERBS, ...CHECK_VERBS, ...STATE_WORDS, ...QUESTION_WORDS],
  ...[...FINITE, ...PREPOSITIONS, 'less', 'fewer', 'more', 'enough', 'me', 'us', 'none', 'ones'],
);

/**
 * True when polite words about an item hold a verb that no list knows: "rice offer lagao please".
 * It stands where a noun does not: last, and not after "the", "for" or another word of its kind.
 */
function asksWithUnknownVerb(given: Words, { isItemWord }: Around): boolean {
  // "Rice ko hata do please": the last word goes with the verb before it.
  const words = given.at(-1) === 'do' ? given.slice(0, -1) : given;
  const last = words.at(-1) ?? '';
  const before = words.at(-2) ?? '';
  const known =
    NOT_ASKING.has(last) || isItemWord(last) || isFiller(last) || isNumber(last) || isPast(last);
  const governed = DETERMINERS.has(before) || ASKED_NOUNS.has(before) || PREPOSITIONS.has(before);
  return !known && !governed && words.some(isItemWord) && !holds(words, TELLING);
}

/** The words after "the tea" in "the tea I will not be taking", with what they do. */
function readWithTopic(words: Words, around: Around): Reading | null {
  const doers = set('i', 'we', 'you', 'they', 'he', 'she', 'someone', 'somebody');
  const at = words.findIndex((word, index) => index > 0 && doers.has(word));
  if (at < 0) return null;
  const topic = words.slice(0, at).some(around.isItemWord);
  const reading = readPart(words.slice(at), { ...around, topic });
  // "The coffee I bought" says which one is meant.
  if (topic && (reading.kind === 'told' || reading.kind === 'aside')) return null;
  return reading.kind === 'bare' || reading.kind === 'aside' ? null : reading;
}

/**
 * "My son wants one more", "my wife is asking for two": a wish of someone of the caller's own, said
 * as theirs. "My son wants to eat it" tells why. Null when the words hold no such wish.
 */
function readRelayed(words: Words, around: Around): Reading | null {
  const [whose, who, ...rest] = words;
  if ((whose !== 'my' && whose !== 'our') || !PEOPLE.has(who ?? '')) return null;
  const said = pastGaps(rest);
  const asks = startsAt(said, 0, ['is', 'asking', 'for']) || startsAt(said, 0, ['wants']);
  if (!asks) return null;
  const wish = pastGaps(said.slice(said[0] === 'wants' ? 1 : 3));
  if (wish[0] === 'to') {
    return callerDoesTask(pastGaps(wish.slice(1))) ? readWish(wish, around) : TOLD;
  }
  // "She wants it" says why it is there, and "she wants another" what is to be done.
  const changes = set('another', 'less', 'fewer', 'no');
  const says = saysNumber(wish, around) || speaksOfDoing(wish) || holds(wish, changes);
  return says ? readWish(wish, around) : TOLD;
}

/** Words that open with an item, a number, or a word that no rule knows. */
function readNoun(words: Words, around: Around, wished: boolean): Reading {
  // "Bread no longer needed", "tea not required", "bread no need".
  const unneeded = words.findIndex(
    (word, index) =>
      (word === 'not' && NEEDED.has(words[index + 1] ?? '')) ||
      (word === 'no' && words[index + 1] === 'need'),
  );
  const plain = unneeded > 0 && !FINITE.has(words[unneeded - 1] ?? '');
  if (plain) return words[unneeded + 2] === 'to' ? NEGATION : UNWANTED;
  if (wished && asksWithUnknownVerb(words, around)) return REQUEST;
  const at = finiteAt(words, around);
  // "Only the bread to be taken off."
  const toBe = words.findIndex(
    (word, index) => word === 'to' && words[index + 1] === 'be' && isPast(words[index + 2] ?? ''),
  );
  if (toBe > 0 && !words.slice(0, toBe).some((word) => FINITE.has(word) || isPast(word))) {
    return words[toBe - 1] === 'not' ? NEGATION : REQUEST;
  }
  const relayed = readRelayed(words, around);
  if (relayed !== null) return relayed;
  if (at > 0) {
    const verb = words[at] ?? '';
    const elided = isPast(verb) && !FINITE.has(verb);
    // "The bread taken off, please": a wish without its verb.
    if (elided && wished && (verb === 'taken' || /ed$/u.test(verb))) return REQUEST;
    return readSaidOf(words.slice(at), around, 'thing', words.slice(0, at).some(isNumber));
  }
  const withTopic = readWithTopic(words, around);
  if (withTopic !== null) return withTopic;
  const counted = words.some(isNumber);
  if (onlyAFact(words) && !words.includes('to')) return QUESTION;
  if (around.asked && !wished) return QUESTION;
  // "Coffee price check, please."
  if (holds(words, CHECK_VERBS) && holds(words, REVIEWED)) return REQUEST;
  const enough = holds(words, set('enough', 'plenty'));
  // "My son drinks a lot of tea", "my hands shake": someone or something of the caller's own.
  const own = (words[0] === 'my' || words[0] === 'our') && words.length > 2;
  if (own && !counted && !wished && !around.isItemWord(words[1] ?? '')) return TOLD;
  if (!counted && !enough && holds(words, STATE_WORDS)) return TOLD;
  return BARE;
}

const MISTAKEN = set('mistake', 'error', 'problem', 'confusion', 'misunderstanding', 'trouble');

/** True when a part that no other rule reads opens with a verb. */
function opensWithVerb(words: Words, around: Around): boolean {
  const [first, second, third] = words;
  if (first === undefined || isNumber(first) || DETERMINERS.has(first) || UNITS.has(first)) {
    return false;
  }
  if (around.isItemWord(first) || AWAY.has(first) || NO_VERB.has(first)) return false;
  if (PREPOSITIONS.has(first)) return false;
  // "Quantity of bread two, please".
  if (FACT_NOUNS.has(first) || MISTAKEN.has(first)) return false;
  // "Remove is what I said last time": the word is spoken of, and asks for nothing.
  if (second === 'is' || second === 'was') return false;
  // "Wrong bread came".
  const named = around.isItemWord(second ?? '') && (isPast(third ?? '') || FINITE.has(third ?? ''));
  if (!isTaskVerb(first) && (named || STATE_WORDS.has(first))) return false;
  if (!isTaskVerb(first) && second !== undefined) {
    // "Guests are coming", "mother said", "today I": the first word is no verb.
    const verbNext = FINITE.has(second) || (isPast(second) && !around.isItemWord(second));
    const doer = PERSONS.some((phrase) => startsAt(words, 1, phrase)) && second !== 'one';
    if (verbNext || doer || (second === 'it' && FINITE.has(third ?? ''))) return false;
  }
  const small = ['of', 'to', 'for', 'in', 'on', 'at', 'by', 'only', 'one', 'less', 'more', 'none'];
  if (small.includes(first)) return false;
  // "Second one", "last one": a place in an order and no verb.
  if (set('second', 'third', 'fourth', 'fifth', 'last', 'other').has(first)) return false;
  return second !== undefined || CHECK_VERBS.has(first) || OTHER_VERBS.has(first);
}

/** True when what follows "not" is no verb: "not the rice", "not two", "not that one", "not both". */
function isContrast(words: Words, isItemWord: (word: string) => boolean): boolean {
  const [first] = pastGaps(words);
  return (
    words[0] === 'both' ||
    words[0] === 'all' ||
    (first !== undefined &&
      (DETERMINERS.has(first) || isNumber(first) || first === 'everything' || isItemWord(first)))
  );
}

/** What the words of one part do, without the polite words and what only leads in to them. */
function readPart(given: Words, around: Around): Reading {
  const polite = without(given, POLITE);
  const wished = holds(given, WISHING_WORDS);
  // "No longer needed" is "not needed".
  let words: Words = polite.flatMap((word, index) =>
    startsAt(polite, index, ['no', 'longer'])
      ? ['not']
      : word === 'longer' && polite[index - 1] === 'no'
        ? []
        : [word],
  );
  // "Tea nahi chahiye" does not want it, and "remove mat karo" denies the verb.
  const nahi = words.findIndex((word) => word === 'nahi' || word === 'nahin');
  if (nahi >= 0 && words[nahi + 1] === 'chahiye') return UNWANTED;
  if (nahi > 0 || (words.includes('mat') && !around.isItemWord('mat'))) return NEGATION;
  const tail = phraseAt(words, words.length - 3, POLITE_ENDS);
  if (tail === 3 && words.length > 3) words = words.slice(0, -3);
  // "No bread, please", and not "no, the bread".
  if (words[0] === 'no' && words[1] !== undefined) {
    const [, second] = words;
    if (second === 'need') return words[2] === 'for' || words[2] === 'of' ? UNWANTED : NEGATION;
    if (second === 'change' || second === 'changes') return NEGATION;
    // "No one should touch it."
    if (second === 'one' && MODALS.has(words[2] ?? '')) return NEGATION;
    if (second === 'more') return words[2] === 'than' ? BARE : NEGATION;
    if (around.isItemWord(second)) {
      // "No tea is left in the shop" tells, and "no tea is needed" wants none.
      const is = words.findIndex((word, at) => at > 1 && /^(?:is|are|was|were)$/u.test(word));
      return is === 2 && !NEEDED.has(words[is + 1] ?? '') ? TOLD : UNWANTED;
    }
  }
  words = pastLeadIns(words);
  const [first, second] = words;
  if (first === undefined || onlyHedges(words)) return ASIDE;
  if (exclaims(words, 0)) return TOLD;
  if (first === 'if' || first === 'see' || first === 'i' || first === 'it') {
    const possible = askedIf(words);
    if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  }
  if (REASONS.has(first)) return TOLD;
  // "Thanks for removing the bread": what follows was done.
  if (first === 'for' && second?.endsWith('ing') === true && !around.isItemWord(second))
    return TOLD;
  // "Once check the price": one time, and not "once it is checked".
  if (first === 'once' && isTaskVerb(second ?? '')) return readVerb(words.slice(1), around, false);
  if (opensWith(words, SUPPOSING) > 0) return QUESTION;
  if (first === 'with' || first === 'without' || first === 'after' || first === 'before') {
    return QUESTION;
  }
  if (first === 'never' && second === 'mind') return ASIDE;
  if (first === 'do' && second === 'not') {
    const [third, ...others] = pastGaps(words.slice(2));
    if (WANTS.has(third ?? '')) return readUnwanted(others, around);
    // "Don't forget to take it off", "don't forget the discount".
    if (third === 'forget') {
      if (others[0] === 'to') return readVerb(others.slice(1), around, false);
      return asksOfReview(others) ? REQUEST : NEGATION;
    }
    // "Don't charge me for the tea", "don't bill the bread": the item is to go.
    const named = others.some(around.isItemWord) || (around.itemTold && holds(others, POINTERS));
    const charges = (third === 'charge' || third === 'bill') && named;
    const bounds =
      saysNumber(others, around) || holds(others, set('more', 'extra', 'full', 'much'));
    return charges && !bounds && !holds(others, FACT_NOUNS) ? UNWANTED : NEGATION;
  }
  // "Please to remove it."
  if (first === 'to' && isTaskVerb(second ?? '')) return readVerb(words.slice(1), around, false);
  if (opensWith(words, OTHER_PHRASES) > 0 && first === 'do') return ASIDE;
  // "Till what date", "on which shelf", "for how much".
  if (PREPOSITIONS.has(first) && ASKING_WORDS.has(second ?? '')) return QUESTION;
  // "Somebody remove it, please."
  if (first === 'somebody' || first === 'someone') {
    const [does = ''] = pastGaps(words.slice(1));
    const asked = isTaskVerb(does) && !SAME_PAST.has(does) && !FINITE.has(does);
    if (asked) return readOther(words.slice(1), around);
  }
  if (first === 'not' && NEEDED.has(second ?? '')) {
    return words[2] === 'to' ? NEGATION : UNWANTED;
  }
  // "Only remove the bread."
  if (first === 'only' && isTaskVerb(second ?? '')) {
    return readVerb(words.slice(1), around, false);
  }
  if (first === 'do' && second === 'something') return REQUEST;
  if (startsAt(words, 0, ['do', 'the', 'needful'])) return REQUEST;
  // "Please correct", "kindly add": what is meant was said before.
  if (second === undefined && isChangeVerb(first) && holds(given, set('please', 'kindly'))) {
    return readVerb(words, around, false);
  }
  // "The tea was a gift, so remove."
  if (second === undefined && around.itemTold && AWAY_ROOTS.test(first) && !isPast(first)) {
    return readVerb(words, around, false);
  }
  // "There must be some mistake".
  if (first === 'there' && holds(words, MISTAKEN)) return TOLD;
  if (first === 'not' && isContrast(words.slice(1), around.isItemWord)) return ASIDE;
  if (first === 'not' || first === 'never') return NEGATION;
  if (first === 'nothing' || first === 'neither') return NEGATION;
  if (first === 'have' && second !== undefined) {
    // "Have they removed it?", and not "have the bread removed".
    const person = PERSONS.find((phrase) => startsAt(words, 1, phrase));
    if (person !== undefined && isPast(pastGaps(words.slice(1 + person.length))[0] ?? '')) {
      return QUESTION;
    }
    if (second === 'they' || second === 'you' || second === 'we' || second === 'i') return QUESTION;
  }
  if (opensWith(words, ASKING_LEADS) > 0 || askedIf(words) !== null) {
    return readQuestion(words, around);
  }
  if (MODALS.has(first)) return readModal(words, around);
  if (QUESTION_WORDS.has(first)) return readQuestion(words, around);
  if (first === 'i' || first === 'we') return readCaller(words, around);
  if (first === 'you') return readYou(words.slice(1), around);

  const other = opensWith(words, OTHERS);
  if (other > 0) {
    // "Nobody should take it off."
    if (first === 'nobody') return MODALS.has(second ?? '') ? NEGATION : TOLD;
    // "My wife is on the phone, she is asking for two."
    const spoken = around.ownTold && /^(?:he|she|they)$/u.test(first);
    const relayed = spoken ? readRelayed(['my', 'family', ...words.slice(1)], around) : null;
    return relayed ?? readSaidOf(words.slice(other), around, 'person', false);
  }
  const thing = opensWith(words, THINGS);
  if (thing > 0 && (FINITE.has(words[thing] ?? '') || GAPS.has(words[thing] ?? ''))) {
    return readSaidOf(words.slice(thing), around, 'thing', false);
  }
  if (first === 'looks' || first === 'seems' || first === 'sounds' || first === 'apparently') {
    return TOLD;
  }
  if (!opensWithVerb(words, around)) return readNoun(words, around, wished);
  if (isPast(first)) return TOLD;
  // "My husband also drinks coffee": a verb of someone else, with the one who does it cut off.
  if (/[^su]s$/u.test(first) && !isTaskVerb(first)) return TOLD;
  if (first.endsWith('ing') && first.length > 5) {
    return set('wondering', 'thinking', 'checking', 'asking', 'hoping').has(first)
      ? QUESTION
      : REQUEST;
  }
  return readVerb(words, around, false);
}

/** What the words before a clause of its own do: "take it off when you like". */
function beforeClause(words: Words): Words {
  if (CHECK_VERBS.has(words[0] ?? '')) return words;
  // "Can you once check the price" and "check it once" say how often.
  const oneTime = (index: number): boolean =>
    words[index] === 'once' &&
    (words[index + 1] === undefined ||
      isTaskVerb(words[index + 1] ?? '') ||
      words[index + 1] === 'please');
  const at = words.findIndex(
    (word, index) => index > 1 && CLAUSE_WORDS.has(word) && !oneTime(index),
  );
  if (at < 0 || askedIf(words) !== null) return words;
  const before = words.slice(0, at);
  // "See if they can", "ask them if", "I was wondering if": the clause says what is asked.
  const last = before.at(-1) ?? '';
  if (holds(before, set('ask', 'see', 'check', 'wondering', 'wonder', 'mind', 'it', 'know'))) {
    return last === 'off' || last === 'out' ? before : words;
  }
  return before;
}

/**
 * "Can I return it if it is bad?", "can I return it later?", "if my son comes, will he be able to
 * return it?": they ask how it would be. `before` is the clause they follow with no mark.
 */
function asksHowItWouldBe(given: Words, before: Part | undefined): boolean {
  const words = without(given, POLITE);
  const [modal = '', person = ''] = pastLeadIns(words);
  const supposed = before?.kind === 'question' && opensWith(before.words, SUPPOSING) > 0;
  if (supposed && MODALS.has(modal) && set('i', 'we', 'he', 'she').has(person)) return true;
  // "Would you take it off if you were me?"
  const asIf = words.findIndex((_word, at) => startsAt(words, at, ['if', 'you', 'were']));
  if (asIf > 0 || holdsPhrase(words, phrases('in my place'))) return true;
  const depends = beforeClause(words).length < words.length;
  // "If I ask them, will they take it off?", "will they take it off if I ask?".
  const theirs = set('will', 'would').has(modal) && person !== 'you' && !isCaller([person]);
  if (theirs) return supposed || depends;
  if (!set('can', 'could', 'may').has(modal) || !isCaller([person])) return false;
  return words.includes('later') || depends;
}

/* ------------------------------------------------------------------------------------------ *
 * The parts of a sentence
 * ------------------------------------------------------------------------------------------ */

/** Words that join two parts. */
const JOINS = set('and', 'but', 'then', 'also', 'plus', 'because', 'so', 'cos');
/** Words that make a question of what was said before them: "two coffees, right?". */
const ASKING_BACK = set('right', 'correct', 'yes', 'yeah', 'no');
/** Words before "but" or "and" that it goes on from: "all but one". */
const ALL_BUT = set('all', 'everything', 'none', 'any', 'nothing');

interface Cut {
  readonly tokens: Token[];
  asked: boolean;
  /** True when "and" joins it to the part before. */
  readonly joined: boolean;
  /** True when "but" sets it against the part before. */
  readonly opposed: boolean;
  /** True when "so" draws it from the part before: "we have guests, so two loaves". */
  readonly concludes: boolean;
  /** True when it follows the part before with no mark and no word that joins them. */
  readonly runsOn: boolean;
}
/** Words that join a part to the one before as more of the same. */
const ADDING = set('and', 'also', 'plus');

/** What a check can be of. */
const CHECKED_NOUNS = set('price', 'prices', 'cost', 'discount', 'discounts', 'offer', 'offers');

/** "Check the bread price and discount": the second noun takes the verb of the part before it. */
const goesOnChecking = (words: Words, before: Part | undefined, around: Around): boolean =>
  before?.kind === 'request' &&
  holds(before.words, CHECK_VERBS) &&
  holds(words, CHECKED_NOUNS) &&
  words.every(
    (word) =>
      CHECKED_NOUNS.has(word) ||
      DETERMINERS.has(word) ||
      POINTERS.has(word) ||
      around.isItemWord(word) ||
      set('its', 'on', 'of', 'for', 'too', 'please', 'as', 'well').has(word),
  );

/**
 * "Remove both the bread and the rice": "both" speaks of two items, and not of two loaves. Said of
 * a plural it stays a number: "both coffees and the tea".
 */
function leaveOutBoth(tokens: Token[], isItemWord: (word: string) => boolean): void {
  const at = tokens.findIndex((token) => token.text === 'both');
  const last = tokens.at(-1)?.text ?? '';
  if (at >= 0 && isItemWord(last) && stem(last) === last) tokens.splice(at, 1);
}

/** True when a clause of its own follows "so", or nothing does: "that is so please remove it". */
const goesOnAfterSo = (word: string): boolean =>
  word === '' ||
  isTaskVerb(word) ||
  isFiller(word) ||
  MODALS.has(word) ||
  DETERMINERS.has(word) ||
  set('i', 'we', 'you', 'they', 'he', 'she', 'it').has(word);

/** The parts of the words, each with whether its sentence ended with a question mark. */
function cutParts(tokens: readonly Token[], isItemWord: (word: string) => boolean): Cut[] {
  const parts: Cut[] = [];
  const open = (joining: string): void => {
    parts.push({
      tokens: [],
      asked: false,
      joined: ADDING.has(joining),
      opposed: joining === 'but',
      concludes: joining === 'so',
      runsOn: false,
    });
  };
  open('');
  const next = (joining = ''): void => {
    if (parts.at(-1)?.tokens.length !== 0) open(joining);
  };
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token === undefined) continue;
    const current = parts.at(-1);
    if (token.kind === 'break') {
      if (token.text === '?' && current !== undefined) {
        const at = current.tokens.length > 0 ? parts.length - 1 : parts.length - 2;
        const asking = parts[at];
        if (asking !== undefined) asking.asked = true;
        // "Two coffees, right?": the mark is on what stands before the word as well.
        const before = parts[at - 1];
        if (before !== undefined && asking?.tokens.every(({ text }) => ASKING_BACK.has(text))) {
          before.asked = true;
        }
      }
      next();
      continue;
    }
    const number = numberAt(tokens, at);
    if (number !== undefined) {
      current?.tokens.push(...tokens.slice(at, number.end));
      at = number.end - 1;
      continue;
    }
    const before = current?.tokens.at(-1)?.text ?? '';
    // "Why is the price so high" and "it is so heavy": the word goes with the one after it.
    const after = tokens[at + 1]?.text ?? '';
    const degree =
      token.text === 'so' &&
      (/^(?:much|many)$/u.test(after) ||
        (/^(?:is|are|was|were)$/u.test(before) && !goesOnAfterSo(after)));
    const joins =
      token.kind === 'word' &&
      JOINS.has(token.text) &&
      !degree &&
      !(token.text === 'but' && ALL_BUT.has(before));
    if (joins && current !== undefined && current.tokens.length > 0) {
      if (token.text === 'and') leaveOutBoth(current.tokens, isItemWord);
      next(token.text);
      if (token.text === 'because' || token.text === 'cos') parts.at(-1)?.tokens.push(token);
      continue;
    }
    current?.tokens.push(token);
  }
  return parts.filter((part) => part.tokens.length > 0);
}

/** The clauses of a part, also where no mark parts them, with each short form written out. */
function cutClauses(cut: Cut, isItemWord: (word: string) => boolean): readonly Cut[] {
  const written = tokensWrittenOut(cut.tokens);
  const words = written.map((token) => token.text);
  const starts = [0, ...clauseStarts(words, isItemWord)];
  return starts.map((from, index) => ({
    tokens: [...tokensWrittenOut(written.slice(from, starts[index + 1]))],
    asked: cut.asked && index === starts.length - 1,
    joined: cut.joined && index === 0,
    opposed: cut.opposed && index === 0,
    concludes: cut.concludes && index === 0,
    runsOn: index > 0,
  }));
}

/** True when words suppose a change: "if I remove the tea", "without the bread". */
function supposesChange(given: Words): boolean {
  const words = pastLeadIns(given);
  if (words[0] === 'without' || words[0] === 'with') return true;
  // "How do I return it and get my money back?"
  const way = words[0] === 'how' && set('do', 'to', 'can', 'could', 'should').has(words[1] ?? '');
  if (way && words.slice(2).some(isTaskVerb)) return true;
  const at = words.findIndex((_word, index) => phraseAt(words, index, SUPPOSING) > 0);
  // "Tell me if they have an offer" asks whether it is so.
  if (at < 0 || set('tell', 'me', 'know', 'check', 'ask', 'see', 'them').has(words[at - 1] ?? '')) {
    return words.includes('without');
  }
  return words.slice(at + 1).some((word) => isTaskVerb(word) || isPast(word) || AWAY.has(word));
}

/**
 * The parts, with what is only supposed read as part of the question: "if I leave the rice and add
 * one tea what will it be", "what would it cost without the rice and put two teas".
 */
function withSuppositions(parts: readonly Part[], cuts: readonly Cut[]): readonly Part[] {
  let supposed = false;
  return parts.map((part, at) => {
    if (part.kind === 'question') {
      supposed = supposesChange(part.words);
      return part;
    }
    const cut = cuts[at];
    const [first = ''] = pastLeadIns(part.words);
    const plain = isTaskVerb(first) && !holds(part.words, set('please', 'kindly'));
    const ends = cuts.findIndex((one, index) => index > at && !one.runsOn);
    const run = parts.slice(at + 1, ends < 0 ? undefined : ends);
    const asksAfter = cut?.runsOn === true && run.some((later) => later.kind === 'question');
    supposed &&= plain && (cut?.joined === true || asksAfter);
    return supposed && part.kind === 'request' ? { ...part, kind: 'question' } : part;
  });
}

/** Small words that may close "I want it": "I want it now", "I like it very much". */
const AFTER_WANTING = set('now', 'still', 'though', 'myself', 'very', 'much', 'too', 'a', 'lot');

/** True for "I want it", "I still like the tea": the caller wants an item and says no more of it. */
function wantsAsIs(given: Words, isItemWord: (word: string) => boolean): boolean {
  const words = pastLeadIns(given);
  if (!isCaller(words)) return false;
  const said = pastGaps(words.slice(1));
  if (!set('want', 'need', 'like', 'love').has(said[0] ?? '')) return false;
  const small = (word: string): boolean =>
    POINTERS.has(word) || DETERMINERS.has(word) || AFTER_WANTING.has(word) || isItemWord(word);
  return said.length > 1 && said.slice(1).every(small) && !said.some(isNumber);
}

/** Words by which the caller does not agree with a wish, or is not sure of it. */
const DISAGREEING =
  /\b(?:i|we) (?:say no|said no|(?:do|did) not (?:agree|think so|know|want that)|disagree|am not sure|are not sure)\b/u;
/** Words by which the caller asks what is best, after a request. */
const ASKING_OPINION =
  /^(?:so )?(?:what do you (?:think|say|suggest)|should (?:i|we)|shall (?:i|we))\b/u;

/** True for a request that someone of the caller's own makes: "my wife says", "my son wants". */
function isRelayed(part: Part, before: Part | undefined): boolean {
  const ownIn = (words: Words): boolean =>
    words.some((word, at) => /^(?:my|our)$/u.test(word) && PEOPLE.has(words[at + 1] ?? ''));
  const said = /^(?:says?|said|saying|thinks|feels)$/u.test(before?.words.at(-1) ?? '');
  const asks = /^(?:my|our|he|she|they) .*\b(?:wants|asking)\b/u.test(part.words.join(' '));
  return (
    (asks && ownIn([...(before?.words ?? []), ...part.words])) || (before !== undefined && said)
  );
}

/**
 * The parts, without the requests that the caller does not make their own: "my wife says remove the
 * rice, but I want it", "my son wants two more, do not give him", "take the rice off, should I".
 */
function withObjections(
  parts: readonly Part[],
  cuts: readonly Cut[],
  isItemWord: (word: string) => boolean,
): readonly Part[] {
  return parts.map((part, at) => {
    if (part.kind !== 'request') return part;
    const later = parts.slice(at + 1);
    const asksBack = /\b(?:should|shall) (?:i|we)$/u.test(part.words.join(' '));
    if (asksBack || ASKING_OPINION.test(later[0]?.words.join(' ') ?? '')) {
      return { ...part, kind: 'question' };
    }
    const relayed = isRelayed(part, parts[at - 1]);
    const goes =
      part.unwanted ||
      part.words.some((word) => AWAY_ROOTS.test(word) || AWAY_VERBS.has(word) || AWAY.has(word));
    const objects = later.some((one, index) => {
      const same = one.items.length === 0 || one.items.some((id) => part.items.includes(id));
      if (!same) return false;
      const opposed = relayed || cuts[at + 1 + index]?.opposed === true;
      if (goes && opposed && wantsAsIs(one.words, isItemWord)) return true;
      if (!relayed) return false;
      const ofOthers = one.words.some((word) => /^(?:else|others?|rest|remaining)$/u.test(word));
      return DISAGREEING.test(one.words.join(' ')) || (one.kind === 'negation' && !ofOthers);
    });
    return objects ? { ...part, kind: 'told', unwanted: false } : part;
  });
}

/** Every word by which an item or its unit can be named, as a singular. */
function namingWords(items: readonly ItemWords[]): ReadonlySet<string> {
  return new Set(items.flatMap((item) => [...item.names, ...item.units]));
}

/** Words that leave out what follows them: "everything except the bread". */
const LEAVING_OUT = set('except', 'excluding', 'besides');
/** Words that end such an exclusion inside a part. */
const LEFT_OUT_UNTIL = set('instead', 'rather', 'or');

/** "In the bag", "my bag": what things are carried in, and not a bag of something. */
function isPlace(words: Words, at: number): boolean {
  if (!/^(?:bags?|baskets?)$/u.test(words[at] ?? '') || words[at + 1] === 'of') return false;
  const before = words[at - 1] ?? '';
  if (at === 1 && set('my', 'our', 'your').has(before)) return true;
  const whose = DETERMINERS.has(before) || before === 'your';
  const lead = whose ? (words[at - 2] ?? '') : before;
  if (lead === 'of' && words[at - 3] === 'out') return true;
  return set('in', 'into', 'inside', 'from', 'to').has(lead);
}

/** The words of a part that may name an item, and those it leaves out, all as singulars. */
function namesIn(
  words: Words,
  around: Around,
): { readonly named: ReadonlySet<string>; readonly leftOut: ReadonlySet<string> } {
  const named = new Set<string>();
  const leftOut = new Set<string>();
  let out = false;
  for (const [at, word] of words.entries()) {
    // "All but one of the coffees" and "instead of two coffees" leave out a number, not the coffee.
    const leaves =
      ((LEAVING_OUT.has(word) || (word === 'but' && ALL_BUT.has(words[at - 1] ?? ''))) &&
        !isNumber(words[at + 1])) ||
      ((startsAt(words, at, ['instead', 'of']) || startsAt(words, at, ['rather', 'than'])) &&
        !isNumber(words[at + 2])) ||
      (word === 'not' && isContrast(words.slice(at + 1), around.isItemWord));
    if (leaves) out = true;
    else if (LEFT_OUT_UNTIL.has(word)) out = false;
    else if (itemWord(word) && around.isItemWord(word) && !isPlace(words, at)) {
      (out ? leftOut : named).add(stem(word));
    }
  }
  return { named, leftOut };
}

/** Words by which a part that says nothing else takes back the one before it. */
const TAKING_BACK = set(...CORRECTIONS, 'mean', 'meant', 'scratch');

/** What a part that is built as a request says instead with its other words; null for a request. */
function readObject(words: Words): Reading | null {
  if (takesNoneAway(words)) return NEGATION;
  const decides = words.some((word) => DECIDING.test(word));
  return decides && !words.some((word) => AWAY_ROOTS.test(word)) ? ASIDE : null;
}

/**
 * True when words after "and" go on with a report: "she said she would check the price and take it
 * off", "the tea was taken out and put back again". A request of its own names its object, and is
 * not what someone else was to do.
 */
function continuesReport(
  words: Words,
  before: Part | undefined,
  isItemWord: (word: string) => boolean,
): boolean {
  const [first = '', next = ''] = pastLeadIns(words);
  if (before?.kind !== 'told' || !isTaskVerb(first) || holds(words, set('please', 'kindly'))) {
    return false;
  }
  const object = POINTERS.has(next) || DETERMINERS.has(next) || isNumber(next) || isItemWord(next);
  if (SAME_PAST.has(first) && !object) return true;
  const told = pastLeadIns(before.words);
  const planned = told.some(
    (word, at) => set('would', 'will', 'to').has(word) && isTaskVerb(told[at + 1] ?? ''),
  );
  return planned && !isCaller(told);
}

/** "The bread and the tea, remove both": "both" is the two items named before, and no number. */
function withItemsForBoth(
  tokens: readonly Token[],
  before: readonly Part[],
  isItemWord: (word: string) => boolean,
): readonly Token[] {
  const [first, second] = before.slice(-2);
  const named = [first, second].every((part) => part?.kind === 'bare' && part.items.length === 1);
  const own = tokens.some((token) => isItemWord(token.text));
  if (!named || own || first?.items[0] === second?.items[0]) return tokens;
  return tokens.map((token) => (token.text === 'both' ? { kind: 'word', text: 'them' } : token));
}

/** The words after "not" in "also not the bread", or null when they open otherwise. */
function withoutNot(
  tokens: readonly Token[],
  isItemWord: (word: string) => boolean,
): readonly Token[] | null {
  const words = tokens.map((token) => token.text);
  const said = pastLeadIns(words);
  const contrasts = said[0] === 'not' && isContrast(said.slice(1), isItemWord);
  return contrasts ? tokens.slice(words.length - said.length + 1) : null;
}

/**
 * "Take the tea and the bread off": the word that ends the last item belongs to the verb before the
 * first, and so to every item between them.
 */
function shareAway(cuts: readonly Cut[], isItemWord: (word: string) => boolean): readonly Cut[] {
  const textOf = (cut: Cut | undefined): Words => cut?.tokens.map((token) => token.text) ?? [];
  const onlyNames = (words: Words): boolean =>
    words.some(isItemWord) &&
    words.every((word) => isItemWord(word) || DETERMINERS.has(word) || isNumber(word));
  return cuts.map((cut, at) => {
    const words = textOf(cut);
    if (!holds(words, AWAY_VERBS) || holds(words, AWAY) || !words.some(isItemWord)) return cut;
    for (let next = at + 1; cuts[next]?.joined === true; next += 1) {
      const named = without(textOf(cuts[next]), POLITE);
      if (onlyNames(named)) continue;
      const last = named.at(-1) ?? '';
      if (!AWAY.has(last) || !onlyNames(named.slice(0, -1))) return cut;
      return { ...cut, tokens: [...cut.tokens, { kind: 'word', text: last }] };
    }
    return cut;
  });
}

/** "I don't want the rice or the bread" says it of each, as with "and not the bread". */
function cutUnwanted(cut: Cut, isItemWord: (word: string) => boolean): readonly Cut[] {
  const words = cut.tokens.map((token) => token.text);
  const at = words.findIndex((word) => word === 'or' || word === 'nor');
  const denied = words.findIndex(
    (word, index) => word === 'not' && WANTS.has(words[index + 1] ?? ''),
  );
  const next = words[at + 1] ?? '';
  const names = at > 0 && (DETERMINERS.has(next) || isItemWord(next));
  if (!names || denied < 0 || denied > at) return [cut];
  const not: Token = { kind: 'word', text: 'not' };
  return [
    { ...cut, tokens: cut.tokens.slice(0, at), asked: false },
    { ...cut, tokens: [not, ...cut.tokens.slice(at + 1)], joined: true, runsOn: true },
  ];
}

/** "I want the rice", "keep the bread and the rice": what follows as "but not the tea" is to go. */
function keepsOthers(parts: readonly Part[]): boolean {
  const said = parts.findLast(({ kind }) => kind !== 'bare' && kind !== 'aside');
  if (said === undefined || said.unwanted) return false;
  if (speaksOfDoing(said.words) || holds(said.words, set('not', 'never'))) return false;
  return (
    (said.kind === 'negation' && holds(said.words, KEEP_VERBS)) ||
    (said.kind === 'request' && holds(said.words, WANTS) && said.items.length > 0)
  );
}

/** The parts of a sentence, in order, with what each does and the items it names. */
export function partsOf(tokens: readonly Token[], items: readonly ItemWords[]): readonly Part[] {
  const naming = namingWords(items);
  const isItemWord = (word: string): boolean => naming.has(stem(word));
  const nouns = nounsOf(items);
  const parts: Part[] = [];
  const clauses = cutParts(tokens, isItemWord).flatMap((cut) => cutClauses(cut, isItemWord));
  const cuts = shareAway(clauses, isItemWord).flatMap((cut) => cutUnwanted(cut, isItemWord));
  let corrected = false;
  let topic = false;
  for (const cut of cuts) {
    const before = parts.at(-1);
    topic = cut.runsOn && (topic || (before?.items.length ?? 0) > 0);
    // "I don't want the rice, and also not the bread": the bread is as little wanted.
    const both = (before?.unwanted === true && cut.joined) || (cut.opposed && keepsOthers(parts));
    const alsoNot = both ? withoutNot(cut.tokens, isItemWord) : null;
    const written = withItemsForBoth(alsoNot ?? cut.tokens, parts, isItemWord);
    const words = written.map((token) => token.text);
    const itemTold =
      parts.some((part) => part.items.length > 0) &&
      parts.every(({ kind, words: told, unwanted }) =>
        kind === 'told' ? !tellsOfTaking(told) : kind === 'bare' || kind === 'aside' || unwanted,
      );
    const around: Around = {
      asked: cut.asked,
      isItemWord,
      nouns,
      topic,
      itemTold,
      ownTold:
        before?.kind === 'told' &&
        before.words.some(
          (word, at) => /^(?:my|our)$/u.test(word) && PEOPLE.has(before.words[at + 1] ?? ''),
        ),
      takingTold: parts.some((part) => part.kind === 'told' && tellsOfTaking(part.words)),
      unwantedTold: parts.some((part) => part.unwanted),
      reviewTold: parts.some((part) => part.kind === 'told' && holds(part.words, REVIEWED)),
    };
    const goesOn = goesOnChecking(words, before, around);
    const main = beforeClause(words);
    const said = goesOn ? REQUEST : readPart(main, around);
    const onlyIf = asksHowItWouldBe(words, cut.runsOn ? before : undefined);
    const read = ((): Reading => {
      if (cut.joined && continuesReport(words, before, isItemWord)) return TOLD;
      if (alsoNot !== null) return UNWANTED;
      if (onlyIf && said.kind === 'request') return QUESTION;
      // "Keep the bread and the rice" says it of each.
      const names = words.every((word) => DETERMINERS.has(word) || isItemWord(word));
      if (cut.joined && names && before?.kind === 'negation') return NEGATION;
      // "Can someone come and see why the price is high": the same one is asked to look.
      const opening = pastLeadIns(words);
      const looks = opening[0] === 'see' || opening[0] === 'confirm';
      const other = cut.joined && looks && before !== undefined && asksOther(before.words);
      if (other) return readOther(opening, around);
      // "I will go home and eat the bread": the verb of the one who was spoken of before.
      const goesOnSaying =
        cut.joined &&
        said.kind === 'request' &&
        before !== undefined &&
        !['request', 'bare'].includes(before.kind) &&
        // "Could you be a dear and pop the tea back?" asks the call for both.
        !(MODALS.has(pastLeadIns(before.words)[0] ?? '') && before.words.includes('you')) &&
        !isTaskVerb(opening[0] ?? '') &&
        !MODALS.has(opening[0] ?? '') &&
        !QUESTION_WORDS.has(opening[0] ?? '') &&
        opensWith(opening, PERSONS) === 0 &&
        opensWithVerb(opening, around);
      return goesOnSaying ? TOLD : said;
    })();
    const reading = read.kind === 'request' ? (readObject(words) ?? read) : read;
    const opensCorrecting =
      opensWith(words, CORRECTION_PHRASES) > 0 || CORRECTIONS.has(words[0] ?? '');
    const names = namesIn(words, around);
    // "Everything is fine except the tea" tells of the tea.
    const tellsOfOne = reading.kind === 'told' && holds(words, LEAVING_OUT);
    const named = tellsOfOne ? new Set([...names.named, ...names.leftOut]) : names.named;
    const leftOut = tellsOfOne ? new Set<string>() : names.leftOut;
    // "Take it off if it is over a hundred rupees": what it depends on is no part of the request.
    const depends = reading.kind === 'request' && main.length < words.length;
    parts.push({
      tokens: depends ? written.slice(0, main.length) : written,
      words: depends ? main : words,
      kind: reading.kind,
      naming: named,
      items: bestItems(items, named),
      leftOut: bestItems(items, leftOut),
      unwanted: reading.unwanted === true,
      corrects: parts.length > 0 && (corrected || opensCorrecting),
      wished: holds(words, WISHING_WORDS) || (cut.concludes && before?.kind !== 'question'),
      goesOn,
    });
    // A part that is nothing but "no" or "sorry" takes back what stands before it.
    corrected =
      reading.kind === 'aside' &&
      holds(words, TAKING_BACK) &&
      words.every((word) => TAKING_BACK.has(word) || isFiller(word) || word === 'i');
  }
  return withSuppositions(withObjections(parts, cuts, isItemWord), cuts);
}
