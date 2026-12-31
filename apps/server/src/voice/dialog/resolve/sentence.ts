import {
  ASKING_WORDS,
  HABITS,
  NEEDED,
  PEOPLE,
  clauseStarts,
  namesOwnLast,
  exclaims,
  isChangeVerb,
  isTaskVerb,
} from './clauses.js';
import { CLAUSE_OPENERS, hangsInHindi, isPoliteClause, setsCondition } from './conditions.js';
import { asksPolitelyInHindi, quotesOtherInHindi, readHindi } from './hindi.js';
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
 * asks. A verb that no list here holds is a request like any other ("yeet the bread"), so no list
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
  /** True when two such words do ("no sorry", "no, wait"): what was said before is replaced. */
  readonly replaces: boolean;
  /** True when it hangs on a condition: "if it is stale", "unless there is an offer". */
  readonly conditional: boolean;
  /** True when "and" joins it to the part before. */
  readonly joined: boolean;
  /** True when "so" draws it from the part before: "I need one more coffee, so three". */
  readonly concludes: boolean;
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
/** After these, "'s" is always "is" or "has". */
const IS_AFTER = set(
  ...['it', 'that', 'there', 'he', 'she', 'what', 'who', 'where', 'how', 'here', 'when', 'why'],
  ...['which', 'this', 'one', 'everything', 'something'],
);
/** What an item has. After its name and "'s" these say what of it is meant: "the bread's price". */
const OWNED = set(
  ...[
    'price',
    'prices',
    'cost',
    'rate',
    'total',
    'discount',
    'offer',
    'weight',
    'size',
    'quantity',
  ],
  ...[
    'own',
    'packet',
    'box',
    'bag',
    'label',
    'sticker',
    'expiry',
    'date',
    'brand',
    'name',
    'maker',
  ],
  ...['barcode', 'code', 'tag', 'pack', 'number', 'amount', 'tax', 'line', 'place', 'share'],
);

/**
 * What "'s" says after a word: "the bread's off the bill" tells what it is, "the tea's got to go"
 * what it has to, and "the bread's price" whose price is meant.
 */
function writtenApostrophe(
  base: string,
  next: string,
  isItemWord: (word: string) => boolean,
): readonly string[] {
  const ofItem = isItemWord(base);
  const does = PEOPLE.has(base) && (next.endsWith('ing') || next === 'not' || isPast(next));
  if (!IS_AFTER.has(base) && !ofItem && !does) return [base];
  if (next === 'got' || next === 'gotta' || next === 'been') return [base, 'has'];
  return ofItem && (next === '' || OWNED.has(next) || isItemWord(next)) ? [base] : [base, 'is'];
}

/** A word written out. `next` is the word after it. */
function writtenOut(
  word: string,
  next: string,
  isItemWord: (word: string) => boolean,
): readonly string[] {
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
      return writtenApostrophe(base, next, isItemWord);
    default:
      return [word];
  }
}

/**
 * True for an "of" where only "off" makes sense, as speech recognition often writes it: "take of
 * the bread", "take the bread of please", "take it of my bill".
 */
function heardOf(
  tokens: readonly Token[],
  at: number,
  isItemWord: (word: string) => boolean,
): boolean {
  if (tokens[at]?.text !== 'of') return false;
  const before = tokens[at - 1]?.text ?? '';
  if (/^(?:take|takes|taking|taken|took)$/u.test(before)) return true;
  if (before !== 'it' && before !== 'them' && !isItemWord(before)) return false;
  const [next = '', after = ''] = tokens.slice(at + 1, at + 3).map((token) => token.text);
  return /^(?:please|now)?$/u.test(next) || /^(?:bill|list|order|receipt)$/u.test(after);
}

/** The same tokens with each short form written out, without an "any more" that ends them. */
function tokensWrittenOut(
  tokens: readonly Token[],
  isItemWord: (word: string) => boolean,
): readonly Token[] {
  const written = tokens.flatMap((token, at): readonly Token[] => {
    if (token.kind !== 'word') return [token];
    if (heardOf(tokens, at, isItemWord)) return [{ kind: 'word', text: 'off' }];
    const all = writtenOut(token.text, tokens[at + 1]?.text ?? '', isItemWord);
    return all.map((text) => ({ kind: 'word', text }));
  });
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
/**
 * "Is it possible for you", "would it be a problem", "is it okay", before "to" or "if": whether
 * something may be done, which asks for it.
 */
const MAY_IT_BE =
  /^(?:is|would|will) it (?:be )?(?:(?:a|an|any|much|too|too much) )?(?:possible|okay|fine|all right|late|problem|trouble|bother|hassle|issue)(?: for (?:the )?\w+)?(?= (to|if)\b)/u;
/** How many words ask that way, with the "to" or the "if" that ends them, or 0. */
function mayItBe(words: Words, link: 'to' | 'if'): number {
  const found = MAY_IT_BE.exec(words.join(' '));
  return found?.[1] === link ? found[0].split(' ').length + 1 : 0;
}
/** Other openings of a question that ask for something to be done. What follows them says what. */
const ASKING_LEADS = phrases(
  ...['is there a way to', 'is there any way to', 'is there a chance to', 'is there any way of'],
  ...['why not', 'any chance of', 'any chance to', 'any way to', 'any way of'],
  ...['it would be better to', 'it would be best to', 'it is best to', 'it is better to'],
  ...['it would be nice to', 'it would be good to', 'it would be great to'],
  ...['is there any chance of', 'what do you say we', 'what do you say you'],
);
/** How many words open a part that asks for what follows them, or 0. */
const askingLead = (words: Words): number => mayItBe(words, 'to') || opensWith(words, ASKING_LEADS);
/** Openings of a request that go on with someone and what they could do. */
const ASKING_IF = phrases(
  ...['is it possible', 'any chance', 'any way'],
  ...['is there any way', 'is there a way', 'is there any chance', 'is there a chance'],
  ...['do you think', 'i was wondering if', 'i am wondering if', 'i wonder if', 'i wondered if'],
  ...['i was hoping', 'i am hoping', 'i hope', 'i was thinking', 'see if', 'check if', 'ask if'],
  ...['i was wondering whether', 'i wonder whether', 'i would appreciate it if', 'if'],
  ...['i would like it if', 'i would be grateful if', 'it would be great if', 'it would help if'],
  ...['i would love it if', 'could you see if', 'can you see if', 'could you check if'],
  ...['can you check if', 'it would be good if', 'it would be nice if'],
);
const POSSIBLE = set('can', 'could', 'would', 'might');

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
  ...['get back to', 'come back to', 'go back to', 'ring me back'],
);
/** Things the call deals with that are no item, after a verb that would otherwise change one. */
const REQUEST_NOUNS = set(
  ...['request', 'requests', 'order', 'call', 'alert', 'alerts', 'watch', 'removal', 'change'],
  ...['changes', 'check', 'correction', 'question', 'review', 'reduction', 'cancellation'],
);
/** "The removal of the tea", "the bread check", and not "the bread from my order". */
function namesRequest(object: Words): boolean {
  const at = object.findIndex((word) => REQUEST_NOUNS.has(word));
  return at >= 0 && !object.slice(0, at).some((word) => PREPOSITIONS.has(word) || AWAY.has(word));
}
/** Verbs that, said of "it" or "that" alone, put the talk aside rather than take an item off. */
const ASIDE_VERBS = set('cancel', 'drop', 'scrap', 'skip', 'forget', 'leave', 'kill', 'scratch');
/** What a caller did with words before: "what I just said", "the thing I asked for". */
const SAID_BEFORE = set('said', 'just', 'asked', 'told', 'mentioned', 'requested', 'wanted');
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

/**
 * True when nothing is what is to go: "remove none of it", "take nothing off", and not "drop it to
 * zero" or "remove nothing but the bread".
 */
function takesNoneAway(words: Words): boolean {
  const goes = (word: string): boolean => AWAY_ROOTS.test(word) || AWAY.has(word);
  return (
    words.some(goes) &&
    words.some((word, at) => {
      const before = words[at - 1] ?? '';
      if (word !== 'nothing') return NOTHING_LEFT.test(word) && before !== 'to';
      const taken = goes(before) || AWAY_VERBS.has(before);
      const next = words[at + 1] ?? '';
      // "Take the bread off nothing else": the bread goes. "Take off nothing else": nothing does.
      const named = !AWAY_VERBS.has(words[at - 2] ?? '');
      if (AWAY.has(before) && named && next === 'else') return false;
      return taken && !/^(?:but|except)$/u.test(next);
    })
  );
}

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

/** What is done with an item at home: "I'm not cooking the rice" leaves it out. */
const USING = set('using', 'eat', 'eating', 'drink', 'drinking', 'cook', 'cooking');
/** The same as `HAVING`, and what else a caller says not to do with an item that is to go. */
const LEAVES_OUT = set(...HAVING, ...USING, 'bother', 'bothering');

/** Verbs by which "I don't ..." tells of the caller, and denies nothing on the bill. */
const TELLS_OF_CALLER = set(
  ...['have', 'see', 'know', 'remember', 'understand', 'eat', 'drink', 'recall', 'hear', 'feel'],
  ...['cook', 'use', 'live', 'come', 'read', 'speak', 'drive', 'trust', 'agree'],
);

/**
 * Verbs of moving, showing or handling something. Of a caller they say what is done with the goods,
 * unless a word of taking away goes with them: "I'm putting the bread in my bag", and "I'm putting
 * the bread back".
 */
const HANDLING = set(
  ...['put', 'show', 'give', 'bring', 'send', 'move', 'throw', 'pack', 'do', 'ring', 'scan', 'cut'],
  ...['pull', 'cross', 'sort', 'knock', 'strike', 'switch', 'hand', 'read', 'list', 'count'],
  ...['compare', 'explain', 'repeat', 'pop'],
);
/** Verbs that, said to someone, leave the bill as it is: "smell the bread", "mind the tea". */
const NOT_ON_BILL = set(
  ...['mind', 'smell', 'taste', 'feel', 'touch', 'open', 'carry', 'pass', 'grab', 'fetch', 'lift'],
  ...['wrap', 'slice', 'eat', 'drink', 'cook', 'brew', 'enjoy', 'love', 'hate', 'miss', 'warm'],
  ...['heat', 'toast', 'serve', 'store', 'squeeze', 'handle', 'share', 'bless', 'praise', 'admire'],
  ...['trust', 'believe', 'excuse', 'forgive', 'pardon', 'face', 'hug', 'thank', 'save'],
);

/** What lies at a till and is no goods. Where it goes is no matter of the bill. */
export const TILL_THINGS = set(
  ...['trolley', 'trolleys', 'cart', 'carts', 'basket', 'baskets', 'receipt', 'receipts', 'card'],
  ...['cards', 'change', 'queue', 'counter', 'till', 'purse', 'wallet', 'cash', 'coin', 'coins'],
  ...['pin', 'phone', 'keys', 'glasses', 'umbrella', 'stick', 'cane', 'ticket', 'belt', 'conveyor'],
  ...['machine', 'scanner', 'door', 'parking', 'handbag', 'backpack', 'line', 'money', 'note'],
);

/** Where a caller buys something instead of here. */
const ELSEWHERE = phrases(
  ...['some other shop', 'from outside', 'from elsewhere', 'somewhere else', 'from another store'],
  ...['from the other shop', 'from another shop', 'from the market', 'from the other store'],
);
/** When something is done or bought instead of now. */
const OTHER_TIMES = phrases(
  ...['next time', 'next week', 'next month', 'another time', 'another day', 'some other time'],
  ...['some other day', 'one day', 'some day', 'someday', 'one of these days', 'tomorrow'],
);
const LATER = set('tomorrow', 'later', 'afterwards', 'tonight');
/** The same words where they open a sentence: "tomorrow I will return it". */
const TIMES_FIRST = [...OTHER_TIMES, ...phrases('later on', 'later', 'afterwards', 'tonight')];

/**
 * What stands before the words of another time that end a part: "" in "take it off next time",
 * "until" and "for" in "leave it until next week". Null when none end it.
 */
function beforeOtherTime(words: Words): string | null {
  for (const phrase of OTHER_TIMES) {
    const at = words.length - phrase.length;
    if (at <= 0 || !startsAt(words, at, phrase)) continue;
    const before = words[at - 1] ?? '';
    return /^(?:until|till|for)$/u.test(before) ? before : '';
  }
  return null;
}

/**
 * True for an item or a number of it with another time and nobody who does something: "no bread next
 * time", "one more tea next week". Not for "two breads, guests tomorrow".
 */
function isForAnotherTime(words: Words, isItemWord: (word: string) => boolean): boolean {
  const [first = ''] = words;
  const opens = /^(?:no|without)$/u.test(first) || DETERMINERS.has(first) || isNumber(first);
  if (!(opens || isItemWord(first)) || holds(words, set('i', 'we'))) return false;
  const time = OTHER_TIMES.find((phrase) =>
    startsAt(words, Math.max(1, words.length - phrase.length), phrase),
  );
  const before = words[words.length - (time?.length ?? 0) - 1] ?? '';
  return time !== undefined && (isItemWord(before) || AWAY.has(before));
}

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
  /** True when an offer or a price was named right before, and nothing asked: "the offer, um". */
  readonly offerNamed: boolean;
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
  ...['discount', 'discounts', 'offer', 'offers', 'deal', 'deals', 'scheme', 'schemes', 'percent'],
);
/** True when words speak of a price or an offer, and not of what was done about it. */
const asksOfReview = (words: Words): boolean =>
  holds(words, REVIEWED) &&
  !speaksOfDoing(words.filter((word) => word !== 'charged')) &&
  !holds(words, set('me', 'review', 'changed', 'if', 'whether'));

/** What one who is there does with a price, where the call itself would only tell it. */
const LOOKS = phrases(
  ...['see', 'confirm', 'find', 'know', 'go over', 'go through', 'run through', 'look up'],
);

/**
 * What someone else is asked to do. One who is asked to see or confirm a price looks at it for the
 * caller: "ask her to see the rice price".
 */
function readOther(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const looks = opensWith(words, LOOKS) > 0;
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
 * "Find out if the price is right", "see if the offer is correct", "find out from the cashier about
 * the offer", "compare the price with the shelf": to look at it, where the call itself would only
 * tell it.
 */
function findsOutPrice(words: Words): boolean {
  if (!holds(words, REVIEWED)) return false;
  const there = holds(words, set('shelf', 'label', 'sticker', 'tag', 'sign', 'poster', 'board'));
  if (words[0] === 'compare') return there;
  if (!/^(?:find out|see) /u.test(words.join(' '))) return false;
  if (/ (?:if|whether) .*\b(?:right|correct|wrong)\b/u.test(words.join(' '))) return true;
  const ofSomeone = words[2] === 'from' && phraseAt(words, 3, PERSON_OBJECTS) > 0;
  return ofSomeone && !holds(words, set('if', 'whether', ...ASKING_WORDS));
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
  const then = verb === 'let' ? null : beforeOtherTime(words);
  // "Leave the rice for next time", "get the rice another day": not now. "Take the tea off next
  // time" and "take two next time" ask for nothing now, and "the bread for tomorrow" is wanted now.
  if (then !== null && verb === 'leave') return UNWANTED;
  if (then === '') {
    const leftOut = HAVING.has(verb) && !speaksOfDoing(words) && !saysNumber(words, around);
    return leftOut ? UNWANTED : TOLD;
  }

  const possible = askedIf(words);
  if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  const checks = opensWith(words, CHECK_PHRASES) || (CHECK_VERBS.has(verb) ? 1 : 0);
  if (checks > 0) {
    // "Can I check the bread price?" asks for a check, and "I want to check my bill" to be told.
    if (byCaller) return asksOfReview(words) ? REQUEST : QUESTION;
    const aside = holdsPhrase(words, CLAUSE_OPENERS) || holds(words, QUESTION_WORDS);
    // "Check they took the tea off", "check that the bread is gone": whether it was done.
    const what = words.slice(words[checks] === 'that' ? checks + 1 : checks);
    const done = finiteAt(what, around) > 0 || PERSONS.some((person) => startsAt(what, 0, person));
    // "Check whether the price is right" asks for a check; "check whether it was removed" does not.
    const ofPrice = words.some((word) => FACT_NOUNS.has(word) || word.startsWith('charg'));
    return (aside || done) && !ofPrice ? QUESTION : REQUEST;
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
  if (!byCaller && findsOutPrice(words)) return REQUEST;
  if (opensWith(words, FACT_PHRASES) > 0 || FACT_VERBS.has(verb)) return QUESTION;
  if (verb === 'let' && (next === 'me' || next === 'us')) {
    // "Let's not have the bread", "let's not bother with it".
    const [not, does = '', ...others] = pastGaps(words.slice(2));
    if (not === 'not' && LEAVES_OUT.has(does)) return readUnwanted(others, around);
    return readVerb(words.slice(2), around, true);
  }
  if ((verb === 'give' || verb === 'get') && (next === 'me' || next === 'us')) {
    const wanted = words.slice(2);
    // "Give me a minute", "give me my change", "get me a bag": nothing on the bill.
    if (isNoGoods(wanted, around)) {
      return ASIDE;
    }
    return onlyAFact(wanted, true) ? QUESTION : REQUEST;
  }
  if (opensWith(words, OTHER_PHRASES) > 0) return ASIDE;
  const object = without(words.slice(1), POLITE);
  const taken = holds(object, AWAY);
  // "Let it be", "let the tea stay": left as it is.
  if (verb === 'let' && holds(object.slice(1), set('be', 'stay', 'remain'))) {
    return saysNumber(object, around) ? REQUEST : NEGATION;
  }
  if (MOVING.has(verb)) return ASIDE;
  if (verb === 'go' && (next === 'with' || next === 'for')) return REQUEST;
  // "Go check the price."
  if (verb === 'go' && isTaskVerb(next ?? '')) return readVerb(words.slice(1), around, byCaller);
  // "Finish the bill without the bread."
  const leaves = object.includes('without') && object.some(around.isItemWord);
  // "I'll pass on the tea."
  if (verb === 'pass' && next === 'on') return UNWANTED;
  // "Send it back" takes it off, and "call me back" does not.
  const goes = taken && (verb === 'send' || !OTHER_VERBS.has(verb));
  if ((OTHER_VERBS.has(verb) || NOT_ON_BILL.has(verb)) && !goes && !leaves) return ASIDE;
  if (ofTillThing(object, around) && !PUTS_RIGHT.has(verb)) return ASIDE;
  if (byCaller && onlyHandles(words, around, HANDLED)) return TOLD;
  // "Put the bread in my bag", "take the tea off the top shelf": where the goods are put, or where
  // they are fetched from, is no change of the bill.
  const carried = without(words, CARRIED_IN);
  if (carried.length < words.length && !movesAmount(carried, around)) return ASIDE;
  // "Charge the tea to my account", "put it on my card": how it is paid.
  if (PAID_WITH.test(words.join(' ')) && !movesAmount(words, around)) return ASIDE;
  // "Bring me the tea", "hand her the bread": the goods change hands, and the bill does not change.
  const hands = /^(?:bring|hand|move)$/u.test(verb) && !holds(object, REVIEWED);
  if (hands && !movesAmount(words, around)) return ASIDE;
  // "Put the coffees together": how they are packed is no change of the bill.
  if (verb === 'put' && object.includes('together')) return ASIDE;
  // "Put my request through", "push it through": it goes on its way, and no line changes. "The
  // offer, put that through" asks for the offer.
  if (object.includes('through') && !object.some(around.isItemWord)) {
    return around.offerNamed && !holds(object, REQUEST_NOUNS) ? REQUEST : ASIDE;
  }
  if (ASIDE_VERBS.has(verb)) {
    const [first, second] = object;
    // "Forget what I said about the tea", "cancel that last thing I said": what was asked is
    // taken back. "Cancel the bread I asked for" takes the bread off.
    const said = object.findIndex(
      (word, index) => word === 'i' && SAID_BEFORE.has(object[index + 1] ?? ''),
    );
    if (said > 0 && !object.slice(0, said).some(around.isItemWord)) return NEGATION;
    const pointed = first === undefined || (POINTERS.has(first) && second === undefined);
    // "The bread is stale, cancel it": after words that only tell of an item, "it" is the item.
    const drops = first !== undefined && around.itemTold && verb !== 'forget' && verb !== 'leave';
    if (pointed && !byCaller && !drops) return NEGATION;
    if (namesRequest(object)) return ASIDE;
    if (first !== undefined && first.endsWith('ing') && !around.isItemWord(first)) return NEGATION;
    if (verb === 'forget' && first === 'to') return NEGATION;
    // "Forget about the discount", "forget the thing about the rice", "skip the offer": put aside,
    // and nothing is to be done.
    const about = verb === 'forget' && object.includes('about');
    const lets = holds(object, verb === 'drop' ? WANTED_NOUNS : REVIEWED);
    if (!taken && (about || (lets && verb !== 'cancel'))) return NEGATION;
  }
  if (HALT_VERBS.has(verb) || startsAt(words, 0, ['hold', 'off'])) return NEGATION;
  if (KEEP_VERBS.has(verb)) {
    if (taken || saysNumber(words, around) || holds(words, set('only', 'none'))) return REQUEST;
    if (verb !== 'leave' || !byCaller) return NEGATION;
    // "I'll leave the bread", and not "I have to leave now".
    const [first = '', second = ''] = object;
    const named = DETERMINERS.has(first) && !PLACES.has(second);
    const left = around.topic || named || object.some((word) => around.isItemWord(word));
    return left || POINTERS.has(first) ? UNWANTED : TOLD;
  }
  // "I want to be rid of the tea."
  if (verb === 'be' && next === 'rid') return REQUEST;
  if (verb === 'be' || verb === 'have') {
    const after = pastGaps(words.slice(1));
    if (verb === 'be' || (isPast(after[0] ?? '') && !around.isItemWord(after[0] ?? ''))) {
      return QUESTION;
    }
    if (onlyAFact(after, true)) return QUESTION;
  }
  // "Can you imagine the tea costs eighty": what follows a verb no list holds is a clause, and with
  // nothing after it the verb asks for nothing that was named.
  if (!isListedVerb(verb) && !HAVING.has(verb)) {
    const clause = finiteAt(words, around);
    const ofObject = /^(?:that|which|who)$/u.test(words[clause - 1] ?? '');
    if (clause > 1 && !ofObject) return QUESTION;
    // "Ask him if I can too" leaves out a verb that was said before.
    const alone = next === undefined && !AFTER_OBJECT.has(verb);
    if (alone && !around.topic && !around.itemTold) return ASIDE;
  }
  return REQUEST;
}

/** What a bill is paid with: "to my account", "on my credit card". */
const PAID_WITH =
  /\b(?:to|on|with|by|from) (?:(?:my|our|the|this) )?(?:\w+ )?(?:account|card|tab|credit|wallet|cash)\b/u;

/** What a caller can leave, and is no goods. */
const PLACES = set(
  ...['shop', 'store', 'place', 'counter', 'queue', 'line', 'house', 'home', 'office', 'building'],
);
/** Verbs by which what stands on a receipt or in a basket is put right. */
const PUTS_RIGHT = set(
  ...[
    'update',
    'fix',
    'correct',
    'adjust',
    'amend',
    'edit',
    'make',
    'do',
    'sort',
    'modify',
    'alter',
  ],
  ...['clear', 'finish', 'set'],
);
const CARRIER_BAG = /^(?:(?:a|any|no|your) )?(?:(?:carrier|plastic|paper|cloth|shopping) )*bags?$/u;
/**
 * True for "a bag" and "two bags for the rice" of someone who wants them, or none: they are to carry
 * things in, and no goods. "Two bags", said of the rice, are its packets.
 */
function wantsToCarry(given: Words, { isItemWord }: Around): boolean {
  const words = given.filter((word) => word !== 'me' && word !== 'us');
  const purpose = words.findIndex((word, at) => at > 0 && (word === 'for' || word === 'to'));
  const held = purpose > 0 && words.slice(purpose).some(isItemWord);
  const bags = held ? words.slice(0, purpose).filter((word) => !isNumber(word)) : words;
  return CARRIER_BAG.test(bags.join(' '));
}

/** True when what is spoken of lies at the till and is no goods: "the trolley", "my change". */
function ofTillThing(object: Words, { isItemWord }: Around): boolean {
  const words = object.filter((word) => !AWAY.has(word) && word !== 'me' && word !== 'us');
  const named = words.some(
    (word) => isItemWord(word) || isNumber(word) || word === 'it' || word === 'them',
  );
  const [first = '', second = ''] = words;
  const thing = DETERMINERS.has(first) ? second : first;
  return !named && TILL_THINGS.has(thing) && (thing !== 'change' || DETERMINERS.has(first));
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
  const plain = plainOf(verb);
  return isTaskVerb(plain) ? { rest: [plain, ...rest], byCaller: isCaller(person) } : null;
}

/**
 * What is wished after "it is best if" and "it would be nice if": "the rice goes back", "the tea was
 * off the bill". Null when nothing is, or when someone is to do it (see `askedIf`).
 */
function wishedIf(words: Words): Words | null {
  const at = words.indexOf('if');
  const opens = words[0] === 'it' && /^(?:is|would|will|might)$/u.test(words[1] ?? '');
  if (!opens || at < 0 || !holds(words.slice(2, at), KINDNESS)) return null;
  const said = words.slice(at + 1);
  if (PERSONS.some((phrase) => startsAt(said, 0, phrase)) || !speaksOfDoing(said)) return null;
  return said.flatMap((word) => (word === 'was' || word === 'were' ? ['should', 'be'] : [word]));
}

/** The words after "if you could", "I was wondering if someone could", "see if they can". */
function askedIf(words: Words): { readonly rest: Words; readonly byCaller: boolean } | null {
  const kindly = kindIf(words);
  if (kindly !== null) return kindly;
  const lead = mayItBe(words, 'if') || opensWith(words, ASKING_IF);
  if (lead === 0) return null;
  const from = words[lead] === 'that' ? lead + 1 : lead;
  const person = PERSONS.find((phrase) => startsAt(words, from, phrase));
  if (person === undefined) return null;
  const rest = words.slice(from + person.length);
  // "Is it possible that they take it off?"
  const plain = startsAt(words, 0, ['is', 'it', 'possible']) && words[lead - 1] !== 'if';
  if (plain && isTaskVerb(rest[0] ?? '')) return { rest, byCaller: isCaller(person) };
  // "I'd appreciate it if you took it off", and not "I was wondering if you took it off".
  const wished = words[lead - 1] === 'if' && words.slice(0, 2).includes('would');
  const does = plainOf(rest[0] ?? '');
  if (wished && isTaskVerb(does)) {
    return { rest: [does, ...rest.slice(1)], byCaller: isCaller(person) };
  }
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
  // "Let her know I do not want it", "inform them that it is wrong": said for "tell them".
  const whom = verb === 'let' ? phraseAt(words, 1, PERSON_OBJECTS) : 0;
  const knows = whom > 0 && words[1 + whom] === 'know';
  if (verb === 'inform' || knows) {
    const said = knows ? words.filter((_word, at) => at !== 1 + whom) : words;
    return readPassedOn(['tell', ...said.slice(1)], around);
  }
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
  // "Ask her about the rice price."
  if (rest[0] === 'about' && person[0] !== 'you' && asksOfReview(rest)) return REQUEST;
  const others = person[0] !== 'you';
  const read = others ? readOther : (given: Words): Reading => readVerb(given, around, false);
  if (rest[0] === 'to') return read(rest.slice(1), around);
  if (verb === 'ask' || verb === 'tell') {
    // "Ask them take it off": the small word before the verb is not always said.
    if (isTaskVerb(pastGaps(rest)[0] ?? '')) return read(rest, around);
    // "He said ten percent off the tea, can you ask them": to look at what was told right before.
    if (verb === 'ask')
      return others && rest.length === 0 && around.reviewTold ? REQUEST : QUESTION;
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
  return read(rest, around);
}

/** "Mind taking the bread off?": said for "would you mind". */
const asksIfMinded = ([first, second = '']: Words): boolean =>
  first === 'mind' && second.endsWith('ing') && !NO_DOING.has(second);

/** What follows "would you mind": "removing the bread", "double checking the price". */
function readMinding(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  if (words[0] === 'not') return NEGATION;
  const [ing = '', ...object] = words[0] === 'double' ? words.slice(1) : words;
  if (!ing.endsWith('ing') || around.isItemWord(ing)) return QUESTION;
  // "Drop it" ends the talk, and "would you mind dropping it" asks for an item to go.
  const verb = plainOf(ing);
  return ASIDE_VERBS.has(verb) ? REQUEST : readVerb([verb, ...object], around, false);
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
  if (modal === 'should' || modal === 'shall') return QUESTION;
  if (caller && (modal === 'would' || modal === 'will')) return QUESTION;
  // "May you take it off?" asks as "can you" does, and "might they take it off?" whether they will.
  const may = modal === 'may' || modal === 'might';
  if (may && !caller && person[0] !== 'you') return QUESTION;
  // "Can they even take it off now?" asks whether it can be done.
  if (words[from + person.length] === 'even') return QUESTION;
  const rest = withoutAble(words.slice(from + person.length));
  const [verb, next] = rest;
  if (verb === undefined) return ASIDE;
  // "Would they let me return it?" asks whether one may.
  if (verb === 'let' && !caller && person[0] !== 'you') return QUESTION;
  if (verb === 'mind') return next === 'if' ? REQUEST : readMinding(rest.slice(1), around);
  if (WANTS.has(verb) || verb === 'recommend' || verb === 'suggest') return QUESTION;
  // The call is asked with "you", and tells; anyone else is asked to go and look.
  if (!caller && person[0] !== 'you') return readOther(rest, around);
  return readVerb(rest, around, caller);
}

/** A question by its first word, or a request that is worded as one. */
function readQuestion(words: Words, around: Around): Reading {
  const lead = askingLead(words);
  if (lead > 0) {
    const rest = words.slice(lead);
    // "It was on offer yesterday, why not today" asks for the reason.
    const reason = words[0] === 'why' && !opensWithVerb(rest, around) && !rest.some(isNumber);
    return rest.length === 0 || reason ? QUESTION : readVerb(rest, around, false);
  }
  const possible = askedIf(words);
  if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  // "Is someone able to check it?", "are you able to take it off?".
  const able = PERSONS.find((phrase) => startsAt(words, 1, [...phrase, 'able', 'to']));
  if (able !== undefined) {
    const rest = words.slice(able.length + 3);
    const other = !isCaller(able) && able[0] !== 'you';
    return other ? readOther(rest, around) : readVerb(rest, around, isCaller(able));
  }
  // "Is it okay if we take it off?", "is it a problem if I return it?"
  const allowed = mayItBe(words, 'if') || (startsAt(words, 0, ['do', 'you', 'mind', 'if']) ? 4 : 0);
  if (allowed > 0) {
    const person = PERSONS.find((phrase) => startsAt(words, allowed, phrase));
    if (person !== undefined) return readVerb(words.slice(allowed + person.length), around, false);
  }
  if (startsAt(words, 0, ['do', 'you', 'mind'])) return readMinding(words.slice(3), around);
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

/** True when only a moment is asked for: "one more minute", "a second". */
const asksForTime = (words: Words, { isItemWord }: Around): boolean =>
  !words.some(isItemWord) &&
  words.some(
    (word, at) =>
      /^(?:minutes?|moments?|seconds?|time)$/u.test(word) &&
      (isNumber(words[at - 1]) ||
        set('a', 'some', 'more', 'few', 'little').has(words[at - 1] ?? '')),
  );

/** True when what is wanted is nothing on the bill: a moment, the trolley, a bag to carry it in. */
const isNoGoods = (words: Words, around: Around): boolean =>
  asksForTime(words, around) || ofTillThing(words, around) || wantsToCarry(words, around);

/** What follows a wish: "want the bread off", "would like to remove it", "need them to check". */
function readWish(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  if (words.length === 0) return ASIDE;
  if (words[0] === 'to') return readVerb(words.slice(1), around, true);
  // "Want me to take it off?", "need us to put it back": it asks whether they should.
  if ((words[0] === 'me' || words[0] === 'us') && words[1] === 'to') return QUESTION;
  if (isNoGoods(words, around)) return ASIDE;
  // "Two loaves I want not one": what is wanted was said before.
  const contrasted = around.topic && isContrast(words.slice(1), around.isItemWord);
  // "I'd prefer not to have the bread."
  if (words[0] === 'not' && words[1] === 'to') return readUnwanted(words.slice(1), around);
  if (words[0] === 'not') return contrasted ? REQUEST : NEGATION;
  const person = PERSON_OBJECTS.find((phrase) => startsAt(words, 0, phrase));
  if (person !== undefined && words[person.length] === 'to') {
    const task = words.slice(person.length + 1);
    return person[0] === 'you' ? readVerb(task, around, false) : readOther(task, around);
  }
  if (person !== undefined && words[person.length] === 'not') return NEGATION;
  const nothing = holds(words, set('nothing', 'none')) || words[0] === 'no';
  if (nothing) return speaksOfDoing(words) || words[0] === 'nothing' ? NEGATION : UNWANTED;
  if (words.some((word, at) => (word === 'not' || word === 'never') && at > 0)) {
    return speaksOfDoing(words) ? NEGATION : REQUEST;
  }
  return onlyAFact(words, true) ? QUESTION : REQUEST;
}

/** "(I'm not) cooking tonight": what the caller does at home, with no item that is to go for it. */
const tellsOfMeals = ([verb = '', ...rest]: Words, { topic, isItemWord }: Around): boolean =>
  USING.has(verb) && !topic && !rest.some((word) => isItemWord(word) || POINTERS.has(word));

/**
 * What follows words that deny, doubt or decline: "I don't want", "I'm not interested in", "I'd
 * rather not". An item that the caller does not want, or does not want to have ("have the bread",
 * "taking it"), is to go. Any other thing that is not to be done leaves the bill as it is: "remove
 * the bread", "returning it". `done` is set where a verb must follow.
 */
function readUnwanted(given: Words, around: Around, done = false): Reading {
  const words = pastGaps(given);
  const [first = '', second = ''] = words;
  if (first === 'to') return readUnwanted(words.slice(1), around, true);
  if (tellsOfMeals(words, around)) return TOLD;
  // "I'm not interested in it", "I won't be able to carry it".
  if (/^(?:for|with|in|of|interested|able)$/u.test(first)) {
    return readUnwanted(words.slice(1), around);
  }
  const names =
    first === '' ||
    [DETERMINERS, POINTERS, NO_DOING].some((all) => all.has(first)) ||
    isNumber(first) ||
    around.isItemWord(first);
  const does = done || first.endsWith('ing') || (isChangeVerb(first) && takesObject(words, around));
  if (does && !names) {
    const has = LEAVES_OUT.has(first) || (first === 'go' && /^(?:with|for)$/u.test(second));
    return has ? readUnwanted(words.slice(1), around) : NEGATION;
  }
  const person = PERSON_OBJECTS.find((phrase) => startsAt(words, 0, phrase));
  if (person !== undefined && (words[person.length] === 'to' || person[0] !== 'them')) {
    return NEGATION;
  }
  // "The tea I will not be taking": what is not wanted was named before.
  if (first === '') return around.topic ? UNWANTED : ASIDE;
  if (isNoGoods(words, around)) return ASIDE;
  if (first === 'anything' || first === 'nothing') return words.some(isPast) ? NEGATION : ASIDE;
  // "I don't want the bread to be on my bill."
  const said = words.join(' ');
  if (/ to be on (?:the|my|our|this) (?:bill|list)$/u.test(said)) return UNWANTED;
  // "I don't want the bread to go", "I don't want to be without the bread".
  const stays = first === 'without' || / to (?:go|be)\b/u.test(said);
  if (stays || speaksOfDoing(words) || holds(words, FACT_NOUNS)) return NEGATION;
  return UNWANTED;
}

/** The words from the verb of what someone would do: past "I'll", "we should", "I want to". */
function doingOf(given: Words): Words {
  const person = PERSONS.find((phrase) => startsAt(given, 0, phrase));
  let words = pastGaps(given.slice(person?.length ?? 0));
  for (;;) {
    const [word = '', next] = words;
    const wishes = next === 'to' && (WANTS.has(word) || /^(?:have|going|ought)$/u.test(word));
    if (wishes) words = pastGaps(words.slice(2));
    else if (MODALS.has(word) || /^(?:be|am|are)$/u.test(word)) words = pastGaps(words.slice(1));
    else return words;
  }
}

/**
 * What a caller does not think, or doubts: "(I don't think) I want the bread" asks for it to go,
 * and "(I doubt) I'll return it" does not.
 */
function readDoubted(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const inner = readPart(words, around);
  if (inner.kind !== 'request' || inner.unwanted === true) return TOLD;
  const ofSomeone = PERSONS.some((phrase) => startsAt(words, 0, phrase));
  return ofSomeone ? readUnwanted(doingOf(words), around, true) : NEGATION;
}

/** The plain form of past forms that do not end in "ed". */
const PLAIN_OF_PAST: ReadonlyMap<string, string> = new Map([
  ...[['took', 'take'] as const, ['got', 'get'] as const, ['gave', 'give'] as const],
  ...[['made', 'make'] as const, ['left', 'leave'] as const, ['kept', 'keep'] as const],
  ...[['brought', 'bring'] as const, ['sent', 'send'] as const, ['lost', 'lose'] as const],
  ...[['threw', 'throw'] as const, ['struck', 'strike'] as const, ['did', 'do'] as const],
]);

/** The plain form of a verb: "taking", "takes" and "took" are "take", "dropped" is "drop". */
function plainOf(word: string): string {
  const past = PLAIN_OF_PAST.get(word);
  if (past !== undefined) return past;
  const ending = /(?:ing|ed|s)$/u.exec(word)?.[0] ?? '';
  if (ending === '') return word;
  const root = word.slice(0, -ending.length);
  if (ending === 's') return isTaskVerb(root) ? root : word;
  const undoubled = root.at(-1) === root.at(-2) ? root.slice(0, -1) : root;
  const known = (verb: string): boolean =>
    isTaskVerb(verb) || HANDLING.has(verb) || HAVING.has(verb) || NOT_ON_BILL.has(verb);
  return [root, `${root}e`, undoubled].find(known) ?? undoubled;
}

/** What a caller is about to do, with "to" after it: "I'm looking to return the tea". */
const MEANING_TO = set(
  ...['going', 'trying', 'planning', 'looking', 'hoping', 'wanting', 'needing', 'wishing'],
);

/** "I'll do without the tea", "I'd be happier without it", "we're fine without the bread". */
const DOES_WITHOUT =
  /^(?:do|go|live|manage|cope|survive|be (?:(?:just|quite|perfectly|much) )?(?:fine|okay|good|happy|happier|better|better off|all right|glad)) without\b/u;

/** How a caller says that they decided against something. */
const DECIDED_AGAINST = phrases('decided against', 'opted against', 'gone off');

/**
 * What a caller decided: "decided against the bread", "chosen not to take the tea", "decided to
 * return it". Null for words that tell of anything else they did.
 */
function readDecided(words: Words, around: Around): Reading | null {
  if (opensWith(words, DECIDED_AGAINST) > 0) return readUnwanted(words.slice(2), around);
  if (!set('decided', 'chosen', 'opted', 'chose').has(words[0] ?? '')) return null;
  const [not, to] = words.slice(1);
  if (not === 'to') return readVerb(words.slice(2), around, true);
  return not === 'not' && to === 'to' ? readUnwanted(words.slice(2), around) : null;
}

/**
 * "Changed my mind": what the caller had in mind to do is not to be done. "About the rice" gives up
 * the rice, and "about returning the rice" keeps it.
 */
function readChangedMind(words: Words, around: Around): Reading {
  // "I was going to take it off but I changed my mind": it stays after all.
  if (around.takingTold) return NEGATION;
  const [link, ...object] = pastGaps(words.slice(3));
  if (!/^(?:about|on|over)$/u.test(link ?? '') || object.length === 0) return REQUEST;
  return readUnwanted(object, around);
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
        if (tellsOfMeals(doing, around)) return TOLD;
        // "I'm not taking the bread", "not going to have it", "not interested in it".
        if (!LEAVES_OUT.has(ing) && ing !== 'interested') return ing === 'sure' ? QUESTION : TOLD;
        return readUnwanted(doing.slice(1), around);
      }
      if (doing[1] === 'to' && MEANING_TO.has(ing)) {
        const read = readVerb(doing.slice(2), around, true);
        const asks = read.kind === 'request' && read.unwanted !== true;
        // "I am going to cook the rice": a plan, and nothing for the bill.
        return asks && !callerDoesTask(pastGaps(doing.slice(2)), around) ? TOLD : read;
      }
      if (ing === 'going' && doing[1] === 'without') return UNWANTED;
      if (DOES_WITHOUT.test(`be ${doing.join(' ')}`)) return UNWANTED;
      if (ing === 'going' && (doing[1] === 'with' || doing[1] === 'for')) return REQUEST;
      if (ing === 'asking') return readPassedOn(['ask', ...doing.slice(1)], around) ?? QUESTION;
      if (set('wondering', 'checking', 'thinking', 'hoping', 'calling').has(ing)) return QUESTION;
      // "I am getting late" and "I am getting tired" say how the caller is.
      const [, state = ''] = doing;
      const object = around.isItemWord(state) || DETERMINERS.has(state) || POINTERS.has(state);
      if (ing === 'getting' && !object && !isNumber(state) && !holds(doing, AWAY)) return TOLD;
      if (!ing.endsWith('ing')) return HAVING.has(ing) ? REQUEST : TOLD;
      // "I'm returning the bread" asks for it, "I'm putting the bread in my bag" tells what the
      // caller does, and "I'm living alone" gives a reason.
      const does = [plainOf(ing), ...doing.slice(1)];
      if (ing === 'paying') return saysNumber(doing, around) ? REQUEST : TOLD;
      return callerDoesTask(does, around) ? readVerb(does, around, true) : TOLD;
    }
    case 'have':
    case 'had':
      // "I had to put it back" tells what was done.
      if (rest[0] === 'to') return verb === 'had' ? TOLD : readVerb(rest.slice(1), around, true);
      if (rest[0] === 'better') return readVerb(rest.slice(1), around, true);
      if (rest[0] === 'got' && rest[1] === 'to') return readVerb(rest.slice(2), around, true);
      if (startsAt(rest, 0, ['changed', 'my', 'mind'])) return readChangedMind(rest, around);
      // "I have no use for the rice", "no interest in returning it", "no room".
      if (/^no (?:use|need|room|space|interest)\b/u.test(rest.join(' '))) {
        const what = rest.slice(rest[2] === 'left' ? 3 : 2);
        return what.length === 0 ? UNWANTED : readUnwanted(what, around);
      }
      return readDecided(rest, around) ?? TOLD;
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
        if (person === 'not') return readUnwanted(others, around, true);
        if (person === 'you' || person === 'they') {
          return others[0] === 'did' && others[1] === 'not' ? NEGATION : REQUEST;
        }
        return readVerb(rest.slice(1), around, true);
      }
      if (wish === 'better') return readVerb(rest.slice(1), around, true);
      if (wish === 'hate') return readUnwanted(rest.slice(1), around);
      if (wish === 'appreciate') return ASIDE;
      if (DOES_WITHOUT.test(rest.join(' '))) return UNWANTED;
      // "I would be glad to be rid of the tea", "I'd be happy to give the bread back", and not "I'd be
      // happy to have the tea".
      if (wish === 'be' && KINDNESS.has(rest[1] ?? '') && rest[2] === 'to') {
        const task = rest.slice(3);
        const goes = task.includes('rid') || holds(task, AWAY);
        const does = callerDoesTask(task, around) && !HAVING.has(task[0] ?? '');
        return goes || does ? readVerb(task, around, true) : TOLD;
      }
      return WANTS.has(wish ?? '') ? readWish(rest.slice(1), around) : readVerb(rest, around, true);
    }
    case 'will':
    case 'shall':
      // "Rice I will get from the other shop": not here.
      if (!denied && HAVING.has(rest[0] ?? '') && holdsPhrase(rest, ELSEWHERE)) return UNWANTED;
      if (denied) {
        const doing = pastGaps(rest.slice(1));
        if (doing.length === 0) return NEGATION;
        return readUnwanted(doing[0] === 'be' ? doing.slice(1) : doing, around, true);
      }
      if (DOES_WITHOUT.test(rest.join(' '))) return UNWANTED;
      if (startsAt(rest, 0, ['be'])) return readCaller(['i', 'am', ...rest.slice(1)], around);
      // "I will bring it back tomorrow", "I'll take it off later": a plan, and nothing for now.
      if (holds(rest, LATER) && (!HAVING.has(rest[0] ?? '') || holds(rest, AWAY))) return TOLD;
      if (rest[0] === 'keep') return saysNumber(rest, around) ? REQUEST : NEGATION;
      // "I'll go with one", and not "I will go home".
      if (rest[0] === 'go') return rest[1] === 'with' || rest[1] === 'for' ? REQUEST : TOLD;
      if (rest[0] === 'pass' && rest[1] === 'on') return UNWANTED;
      return callerDoesTask(rest, around) ? readVerb(rest, around, true) : TOLD;
    case 'can':
    case 'could':
    case 'may':
    case 'might': {
      const [doing] = rest;
      // "We can return this bag" and "I can forget the rice" offer it, and "I could" only thinks of
      // it.
      const changes = isChangeVerb(doing ?? '') || ASIDE_VERBS.has(doing ?? '');
      const offers = verb === 'can' && !denied && changes;
      const gives = offers && !HAVING.has(doing ?? '');
      if (gives) return readVerb(rest, around, true);
      if (!denied && DOES_WITHOUT.test(rest.join(' '))) return UNWANTED;
      // "We can get the rice another day."
      const notNow = HAVING.has(doing ?? '') && !speaksOfDoing(rest);
      if (!denied && notNow && beforeOtherTime(rest) === '') return UNWANTED;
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
      if (next === 'think') return readDoubted(others, around);
      // "I do not like the bread" judges it, and "I do not want it" asks for it to go.
      if ((next === 'like' || next === 'love') && others[0] !== 'to') return TOLD;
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
  // "I wanted only one", "I asked for just one", "I meant to get one, not two": it is still wanted.
  const wished =
    verb === 'wanted' ||
    (verb === 'asked' && rest[0] === 'for') ||
    (verb === 'meant' && rest[0] === 'to' && HAVING.has(rest[1] ?? ''));
  const wanted = wished && (only || holds(after, set('only', 'just', 'not', 'instead')));
  if (wanted && saysNumber(rest, around)) return REQUEST;
  // "I doubt I'll need the rice" says what "I don't think I need it" does.
  if (verb === 'doubt') return readDoubted(rest, around);
  if (verb === 'hope' || verb === 'wish' || verb === 'trust') {
    if (verb === 'wish' && rest[0] === 'to') return readWish(rest, around);
    // "I hope you take it off" and "I wish they would" ask for it. "I hope they did not take it
    // off", "I wish I had one more" and "I wish the rice was cheaper" do not.
    const person = PERSONS.find((phrase) => startsAt(rest, 0, phrase)) ?? [];
    const said = pastGaps(rest.slice(person.length));
    const doing = POSSIBLE.has(said[0] ?? '') ? pastGaps(said.slice(1)) : said;
    const unreal = verb === 'wish' && isCaller(person);
    const asks = person.length > 0 && isTaskVerb(doing[0] ?? '') && !FINITE.has(doing[0] ?? '');
    return asks && !unreal ? readOther(doing, around) : TOLD;
  }
  // "I like the tea" says what the caller likes, and "I'd like the tea" what they want.
  if ((verb === 'like' || verb === 'love') && rest[0] !== 'to') return TOLD;
  if (WANTS.has(verb)) return readWish(after, around);
  if (startsAt(words, 0, ['changed', 'my', 'mind'])) return readChangedMind(words, around);
  // "I take that back about the bread": it is the words that are taken back.
  if (
    /^take (?:(?:all )?(?:that|it|this) back|back (?:what|that|everything i))\b/u.test(
      words.join(' '),
    )
  ) {
    return NEGATION;
  }
  const decided = readDecided(words, around);
  if (decided !== null) return decided;
  if (isPast(verb) || SAME_PAST.has(verb)) return TOLD;
  if (FACT_VERBS.has(verb) || set('notice', 'hate', 'eat', 'drink', 'live', 'pay').has(verb)) {
    return TOLD;
  }
  // "I take one off" asks for it. "I cook for myself" tells what the caller does, and "I nearly
  // asked you to take it off" what was not asked.
  const habit =
    (set('get', 'buy', 'keep', 'use', 'bring', 'make').has(verb) && !holds(words, AWAY)) ||
    holds(given, HABITS) ||
    words.includes('every');
  return (callerDoesTask(words, around) && !habit) || only ? readVerb(words, around, true) : TOLD;
}

/** Where a caller keeps or carries what they have, as the goods end up there: "in my bag". */
const CARRIED_IN = phrases(
  ...['in my bag', 'into my bag', 'in the bag', 'into the bag', 'inside my bag', 'out of my bag'],
  ...['from my bag', 'in my handbag', 'into my handbag', 'in my backpack', 'in my purse'],
  ...['in my hand', 'in my hands', 'in my pocket', 'in my fridge', 'in my car', 'to my car'],
  ...['on the counter', 'on the belt', 'on the table', 'on the floor', 'out of the bag'],
  ...['off the shelf', 'from the shelf', 'off that shelf', 'from that shelf', 'off the top shelf'],
  ...['from the top shelf', 'off the bottom shelf', 'from the bottom shelf', 'off the display'],
);
/** The same for what a caller does with their own hands: "I'm putting it in my basket". */
const CARRIED_BY_CALLER = [
  ...CARRIED_IN,
  ...phrases(
    ...['in my basket', 'into my basket', 'in my trolley', 'into my trolley', 'in my cart'],
    ...['into my cart', 'out of my basket', 'out of my trolley', 'out of my cart'],
  ),
];
/** Verbs by which goods only change hands, whatever number of them. */
const HANDS_ON = set('show', 'give', 'bring', 'send', 'hand', 'read', 'list', 'explain', 'repeat');
/** What a caller may wish to do with the goods, and asks for nothing by it. */
const HANDLED = set(...HANDS_ON, 'put', 'pack', 'move', 'pop');

/** True when words say that something is to go, or to be more or less than it is. */
const movesAmount = (words: Words, around: Around): boolean =>
  holds(words, AWAY) || holds(words, set('down', 'up')) || saysNumber(words, around);

/** True when a caller only speaks of handling the goods: "put it in my bag", "show her the tea". */
function onlyHandles(words: Words, around: Around, verbs: ReadonlySet<string>): boolean {
  const [verb = ''] = words;
  if (!verbs.has(verb)) return false;
  const counts = HANDS_ON.has(verb) && !holds(words, AWAY) && !holds(words, set('down', 'up'));
  return counts || !movesAmount(words, around);
}

/** True when an object or a word of taking away follows the verb: "put it back", "send back one". */
function takesObject(words: Words, { isItemWord }: Around): boolean {
  const opens = (word = ''): boolean =>
    POINTERS.has(word) || DETERMINERS.has(word) || isNumber(word) || isItemWord(word);
  return opens(words[1]) || (AWAY.has(words[1] ?? '') && opens(words[2]));
}

/** True when what the caller does, or will do, is a change of the bill or a look at it. */
function callerDoesTask(words: Words, around: Around): boolean {
  const [verb = ''] = words;
  if (set('come', 'go', 'say', 'tell', 'see', 'help', 'sort').has(verb)) return false;
  // "I'm looking for the rice."
  if (verb === 'look' && words[1] === 'for') return false;
  if (NOT_ON_BILL.has(verb) || holdsPhrase(words, CARRIED_BY_CALLER)) return false;
  if (onlyHandles(words, around, HANDLING)) return false;
  // "I'm sending it back", and not "I walk back home with the tea".
  if (holds(words, AWAY)) return around.topic || takesObject(words, around);
  return isTaskVerb(verb) || AWAY_ROOTS.test(verb) || HAVING.has(verb) || verb === 'request';
}

/** "You ...": "you set it to one" tells, "you take it off" and "you can take it off" ask. */
function readYou(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const [verb, ...after] = words;
  const rest = pastGaps(after);
  if (verb === undefined) return ASIDE;
  if (HABITS.has(verb)) return TOLD;
  if (verb === 'people' || verb === 'guys') return readYou(after, around);
  // "You needn't check it."
  if ((MODALS.has(verb) || verb === 'need') && rest[0] === 'not') return NEGATION;
  if (MODALS.has(verb)) {
    if (rest[0] === 'have' && isPast(pastGaps(rest.slice(1))[0] ?? '')) return TOLD;
    const must = (rest[0] === 'have' || rest[0] === 'need') && rest[1] === 'to';
    if (must) return readVerb(rest.slice(2), around, false);
    // "The bread you can keep": said to a shop, it is not wanted. "You can keep it on there" leaves
    // it on the bill.
    const named = around.topic || around.itemTold || rest.some(around.isItemWord);
    const stays = holds(rest, set('on', 'in', 'there', 'here', 'as')) || saysNumber(rest, around);
    if (verb === 'can' && rest[0] === 'keep' && named && !stays) {
      return readUnwanted(rest.slice(1), around);
    }
    return verb === 'will' || verb === 'would' ? TOLD : readVerb(rest, around, false);
  }
  if (verb === 'do') return rest[0] === 'not' ? NEGATION : readVerb(rest, around, false);
  if ((verb === 'have' || verb === 'need') && rest[0] === 'to') {
    return readVerb(rest.slice(1), around, false);
  }
  if (verb === 'have' || verb === 'are' || isPast(verb) || SAME_PAST.has(verb)) return TOLD;
  // "You want me to take it off", "you sure it is off": it says or asks how someone else is.
  const asks = !WANTS.has(verb) && (isTaskVerb(verb) || opensWithVerb(words, around));
  return asks ? readVerb(words, around, false) : around.asked ? QUESTION : TOLD;
}

/** What a number that is enough "will" do: "one will do", "two would be plenty". */
const SUFFICING = phrases(
  ...['do', 'suffice', 'work', 'last', 'be enough', 'be fine', 'be plenty', 'be okay'],
  ...['be perfect', 'be ideal', 'be sufficient', 'be all right'],
);
/** True for the same, and for what would be welcome: "three boxes would be lovely". */
const suffices = (words: Words): boolean =>
  opensWith(words, SUFFICING) > 0 || (words[0] === 'be' && KINDNESS.has(words[1] ?? ''));

/** What something is said to be: "what I want removed", "the one thing I want off". */
const WHAT_IS_WANTED =
  /^(?:what|all|the (?:one|only)(?: (?:one|thing|item))?|the (?:one|thing|item)) (?:that )?(?:i|we) (?:(?:do|did|would|really|actually|just|only|ever) )*(?:want|need|like|wanted|needed|asked for)\b/u;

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
      // "It must be a mistake", "must be the bread": a guess, and "it must be taken off" asks.
      const guesses = verb === 'must' && doing[0] === 'be' && !speaksOfDoing(doing);
      if (guesses && !counted && !saysNumber(doing, around)) return TOLD;
      if (!denied) return subject === 'person' ? readOther(doing, around) : REQUEST;
      // "It should not come off" wants it left, and "it should not cost that much" tells.
      const moves = isTaskVerb(doing[0] ?? '') || /^(?:go|come|stay)$/u.test(doing[0] ?? '');
      if (doing[0] !== 'be') return subject === 'person' || moves ? NEGATION : TOLD;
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
      // "One will do", "two would be enough", and not "two will cost me how much".
      if (counted && !denied && suffices(next)) return REQUEST;
      if (denied && next[0] === 'be' && NEEDED.has(next[1] ?? '')) return UNWANTED;
      // "It will have to go", "the tea will need to come off".
      if (!denied && /^(?:have|need)$/u.test(next[0] ?? '') && next[1] === 'to') {
        return subject === 'person' ? TOLD : REQUEST;
      }
      return TOLD;
    case 'has':
    case 'have':
    case 'had': {
      // "The bread has got to go" says "it has to go", and so does "it had better go".
      const must = next[0] === 'got' ? next.slice(1) : next;
      const asks = verb === 'had' ? must[0] === 'better' : must[0] === 'to';
      if (!asks || denied) return TOLD;
      return subject === 'person' ? readOther(must.slice(1), around) : REQUEST;
    }
    case 'does':
    case 'do':
      if (denied && next[0] === 'need' && next[1] === 'to') return NEGATION;
      return denied ? TOLD : readSaidOf(next, around, subject, counted);
    case 'was':
    case 'were':
      // "The rice was not supposed to be on there."
      return denied && /^(?:supposed|meant)$/u.test(next[0] ?? '') ? UNWANTED : TOLD;
    case 'is':
    case 'are': {
      const [state] = next;
      if ((state === 'supposed' || state === 'meant') && next[1] === 'to') {
        // "She is meant to take it off" says what is her task.
        return subject === 'person' ? TOLD : denied ? UNWANTED : REQUEST;
      }
      if (state === 'to') return denied ? NEGATION : REQUEST;
      // "That's what I want removed", "one is all I asked for", and "that's all I need", which asks
      // for nothing more.
      if (WHAT_IS_WANTED.test(next.join(' '))) {
        return denied || !(speaksOfDoing(next) || counted) ? ASIDE : REQUEST;
      }
      if (denied && NEEDED.has(state ?? '')) return next[1] === 'to' ? NEGATION : UNWANTED;
      // "It is a no to the tea", "the tea is not coming home with me".
      if (!denied && state === 'a' && next[1] === 'no') return UNWANTED;
      const along = /^(?:coming|going) (?:home|along|with (?:me|us))\b/u.test(next.join(' '));
      if (denied && along) return UNWANTED;
      // "The tea is not mine", "that is not my rice": said at a till of what is to come off.
      const whose = state === 'my' || state === 'our';
      if (denied && whose && around.isItemWord(next[1] ?? '')) return UNWANTED;
      if (denied && (state === 'mine' || state === 'ours')) return UNWANTED;
      if (denied || !counted) return TOLD;
      // "One is enough", and "two coffees is one too many".
      const enough =
        next[1] === 'enough' ||
        /\btoo (?:many|much)$/u.test(next.join(' ')) ||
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
  let wished = false;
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
      // "The tea I would like gone": what is wanted done to it is none either.
      wished ||= WANTS.has(words[past] ?? '');
      at = past + 1;
      continue;
    }
    if (at > 0 && FINITE.has(word)) return at;
    if (at > 0 && !wished && isPast(word) && !around.isItemWord(word)) return at;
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
/** Every word that is known to be no verb by which a caller asks for something on the bill. */
const NOT_ASKING = set(
  ...[...FACT_NOUNS, ...REVIEWED, ...ASKED_NOUNS, ...NO_VERB, ...GAPS, ...DETERMINERS, ...UNITS],
  ...[...POINTERS, ...AWAY, ...FACT_VERBS, ...CHECK_VERBS, ...STATE_WORDS, ...QUESTION_WORDS],
  ...[...FINITE, ...PREPOSITIONS, 'less', 'fewer', 'more', 'enough', 'me', 'us', 'none', 'ones'],
);

/** "The offer on the rice runs out today": after "the" and a noun, a verb that no list holds. */
const tellsWithUnknownVerb = (words: Words, { isItemWord }: Around): boolean =>
  DETERMINERS.has(words[0] ?? '') &&
  words.some((word, at) => {
    const known = NOT_ASKING.has(word) || BEFORE_NOUNS.has(word) || isFiller(word);
    const noun = isItemWord(words[at - 1] ?? '') || REVIEWED.has(words[at - 1] ?? '');
    return at > 1 && noun && !known && !isItemWord(word) && /[^su]s$/u.test(word);
  });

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

/** Verbs of an errand by which something is fetched or kept. */
const FETCHING = set('get', 'bring', 'buy', 'pick', 'fetch', 'grab', 'collect', 'keep', 'carry');

/**
 * "My son wants one more", "my wife is asking for two": a wish of someone of the caller's own, said
 * as theirs. "My son wants to eat it" tells why. Null when the words hold no such wish.
 */
function readRelayed(words: Words, around: Around): Reading | null {
  const [whose, who, ...rest] = words;
  if ((whose !== 'my' && whose !== 'our') || !PEOPLE.has(who ?? '')) return null;
  const said = pastGaps(rest);
  // "My wife wants me to take it off", "she told me to": what the caller was sent to do.
  if (/^(?:wants|told|asked) (?:me|us) to\b/u.test(said.join(' '))) {
    const task = pastGaps(said.slice(3));
    // "She told me to get the tea on my way back": sent to fetch it.
    const fetches = FETCHING.has(task[0] ?? '') && !task.includes('more');
    const does = !fetches && (AWAY_ROOTS.test(task[0] ?? '') || speaksOfDoing(task));
    return does && callerDoesTask(task, around) ? readVerb(task, around, true) : TOLD;
  }
  const asks = startsAt(said, 0, ['is', 'asking', 'for']) || startsAt(said, 0, ['wants']);
  if (!asks) return null;
  const wish = pastGaps(said.slice(said[0] === 'wants' ? 1 : 3));
  if (wish[0] === 'to') {
    return callerDoesTask(pastGaps(wish.slice(1)), around) ? readWish(wish, around) : TOLD;
  }
  // "She wants it" says why it is there, and "she wants another" what is to be done.
  const changes = set('another', 'less', 'fewer', 'no');
  const says = saysNumber(wish, around) || speaksOfDoing(wish) || holds(wish, changes);
  return says ? readWish(wish, around) : TOLD;
}

/** "The only thing I want off is", "what we don't need is", "the one I'd like to return is". */
const WISH_BEFORE_IS =
  /^(?:the (?:only |one |other )?(?:things?|ones?|items?)|what|all) (?:that )?(?:i|we) (?:(?:do|would|did|really|actually|just) )*(not )?(?:really )?(?:want|wanted|need|like)\b ?(.*?) ?\b(?:is|are|was)\b (.+)$/u;

/** A wish that names what it is about last: "the only thing I want off is the rice". */
function readCleft(words: Words, around: Around): Reading | null {
  const found = WISH_BEFORE_IS.exec(words.join(' '));
  if (found === null || around.asked) return null;
  const [, not, done = '', object = ''] = found;
  if (!object.split(' ').some((word) => around.isItemWord(word) || isNumber(word))) return null;
  if (not !== undefined) return speaksOfDoing(done.split(' ')) ? NEGATION : UNWANTED;
  return readWish([...object.split(' '), ...done.split(' ').filter(Boolean)], around);
}

/** Words that open with an item, a number, or a word that no rule knows. */
function readNoun(words: Words, around: Around, wished: boolean, begs: boolean): Reading {
  // "Bread no longer needed", "tea not required", "bread no need".
  const unneeded = words.findIndex(
    (word, index) =>
      (word === 'not' && NEEDED.has(words[index + 1] ?? '')) ||
      (word === 'no' && words[index + 1] === 'need'),
  );
  const plain = unneeded > 0 && !FINITE.has(words[unneeded - 1] ?? '');
  if (plain) return words[unneeded + 2] === 'to' ? NEGATION : UNWANTED;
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
    const subject = words.slice(0, at);
    // "A single packet of coffee will do", "a coffee is enough", "another tea would be nice".
    const single = subject.some(
      (word, index) =>
        /^(?:single|another|fewer|less)$/u.test(word) ||
        (word === 'a' && around.isItemWord(subject[index + 1] ?? '')),
    );
    return readSaidOf(words.slice(at), around, 'thing', single || subject.some(isNumber));
  }
  const withTopic = readWithTopic(words, around);
  if (withTopic !== null) return withTopic;
  const counted = words.some(isNumber);
  if (!wished && !counted && tellsWithUnknownVerb(words, around)) return TOLD;
  if (onlyAFact(words) && !words.includes('to')) return QUESTION;
  // "Rice off yet", "tea off, right": asked without a mark.
  const asksBack = /^(?:yet|right|correct|innit|eh|huh)$/u.test(words.at(-1) ?? '');
  if ((around.asked || asksBack) && !begs) return QUESTION;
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

/** Verbs that take more than an object: "charge me for one", "bill me for two". */
const CHARGING = set('charge', 'bill', 'refund', 'credit', 'purchase', 'order', 'weigh', 'try');
/** Verbs of where someone goes or stays, who does nothing to the bill by it. */
const MOVING = set(
  'come',
  'run',
  'walk',
  'stay',
  'sit',
  'stand',
  'hurry',
  'drive',
  'stick',
  'step',
);

/** True for the plain form of a verb that one of the lists holds, whatever it asks for. */
const isListedVerb = (word: string): boolean =>
  isTaskVerb(word) ||
  AWAY_ROOTS.test(word) ||
  DECIDING.test(word) ||
  [FACT_VERBS, CHECK_VERBS, OTHER_VERBS, ASIDE_VERBS, HALT_VERBS, KEEP_VERBS].some((all) =>
    all.has(word),
  ) ||
  [HANDLING, NOT_ON_BILL, CHARGING, MOVING].some((all) => all.has(word));
/** The verbs of two words that the lists hold: "turn off", "find out", "take a look". */
const LISTED_PHRASES = [...FACT_PHRASES, ...CHECK_PHRASES, ...OTHER_PHRASES, ...ENSURING];

/** Words that open the way to a noun, or to a clause, and are no verb: "regarding the tea". */
const BEFORE_NOUNS = set(
  ...['regarding', 'concerning', 'considering', 'despite', 'beside', 'near', 'under', 'over'],
  ...['between', 'among', 'within', 'during', 'including', 'versus', 'via', 'like', 'unlike'],
  ...['plus', 'minus', 'whatever', 'whichever', 'however', 'either', 'neither', 'almost', 'nearly'],
  ...['such', 'quite', 'rather', 'same', 'than', 'as', 'so', 'because', 'whereas', 'while', 'per'],
  ...['hardly', 'barely', 'exactly', 'roughly', 'about', 'around', 'above', 'below', 'beyond'],
  ...['except', 'excluding', 'besides', 'next', 'last', 'other', 'or', 'nor', 'and', 'but', 'if'],
  ...['first', 'second', 'third', 'fourth', 'fifth'],
  ...['against', 'across', 'along', 'towards', 'not', 'never', 'ever', 'thats', 'whose', 'called'],
);

/** Where on the bill something stands: "from my bill", "off the list". */
const ON_THE_BILL = set(
  ...[
    'bill',
    'list',
    'order',
    'basket',
    'cart',
    'receipt',
    'shopping',
    'purchase',
    'there',
    'here',
  ],
);
/** "Remove the bread was his idea", "take it off is what I said": the words are spoken of. */
const isSpokenOf = (words: Words, { isItemWord }: Around): boolean =>
  isListedVerb(words[0] ?? '') &&
  words.some((word, at) => {
    const before = words[at - 1] ?? '';
    if (at < 2 || !(isItemWord(before) || AWAY.has(before))) return false;
    return word === 'was' || (word === 'is' && ASKING_WORDS.has(words[at + 1] ?? ''));
  });

/** Small words that may follow the object of a verb: "nuke the bread now", "yeet it too". */
const AFTER_OBJECT = set(
  ...['now', 'today', 'too', 'also', 'instead', 'completely', 'entirely', 'altogether', 'totally'],
  ...['again', 'then', 'first', 'as', 'well', 'already', 'straight', 'quickly', 'one', 'ones'],
  ...['yaar', 'na', 'okay', 'yes', 'both', 'all', 'only', 'just'],
);

/**
 * Where the object of a verb ends that no list holds, when it follows the verb directly: after
 * "nuke the bread", "yeet it" or "junk one of those". 0 when it does not: "lovely fresh bread",
 * "careful with the bread", "brown bread".
 */
function objectEnd(words: Words, { isItemWord }: Around): number {
  const [, opens = '', second = ''] = words;
  const counted = isNumber(opens) || opens === 'both' || opens === 'all' || opens === 'another';
  if (!POINTERS.has(opens) && !DETERMINERS.has(opens) && !counted) return 0;
  const item = words.findIndex((word, at) => at > 0 && isItemWord(word));
  const between = item < 0 ? [] : words.slice(1, item);
  const reaches = between.every(
    (word) => word === 'of' || !(PREPOSITIONS.has(word) || FINITE.has(word) || isPast(word)),
  );
  if (item > 0 && item < 6 && reaches) {
    let end = item + 1;
    while (isItemWord(words[end] ?? '') || /^ones?$/u.test(words[end] ?? '')) end += 1;
    return end;
  }
  // "Yeet it", "junk one of them", "nix that one", and not "green one", "second one".
  if (/^(?:one|ones|lot)$/u.test(second)) return 3;
  if (second === 'of') return POINTERS.has(words[3] ?? '') ? 4 : 0;
  const alone = second === '' || AFTER_OBJECT.has(second) || AWAY.has(second);
  const points = POINTERS.has(opens) || opens === 'both' || opens === 'all';
  return points && (alone || PREPOSITIONS.has(second)) ? 2 : 0;
}

/** True when nothing but small words follows an object: "off my bill now", "to one", "by two". */
function endsWithObject(rest: Words): boolean {
  for (let at = 0; at < rest.length; at += 1) {
    const word = rest[at] ?? '';
    if (AFTER_OBJECT.has(word) || AWAY.has(word) || isNumber(word)) continue;
    if (!set('from', 'of', 'on', 'in', 'to', 'by', 'at').has(word)) return false;
    const place = rest.findIndex((one, index) => index > at && !DETERMINERS.has(one));
    const said = rest[place] ?? '';
    if (place < 0 || !(ON_THE_BILL.has(said) || isNumber(said) || AWAY.has(said))) return false;
    at = place;
  }
  return true;
}

/**
 * True when a part that no other rule reads opens with a verb: one that a list holds, or any other
 * word whose object follows it directly and ends the part ("yeet the bread").
 */
function opensWithVerb(words: Words, around: Around): boolean {
  const [first, second] = words;
  if (first === undefined || around.isItemWord(first)) return false;
  // "Quantity of bread two, please".
  if (FACT_NOUNS.has(first) || AWAY.has(first)) return false;
  // "Remove is what I said last time": the word is spoken of, and asks for nothing.
  if (second === 'is' || second === 'was') return false;
  if (opensWith(words, LISTED_PHRASES) > 0 || startsAt(words, 0, ['hold', 'off'])) return true;
  if (!isListedVerb(first)) {
    if (NOT_ASKING.has(first) || BEFORE_NOUNS.has(first) || MISTAKEN.has(first)) return false;
    if (isNumber(first) || /(?:ly|ing|[^su]s)$/u.test(first) || PEOPLE.has(first)) return false;
    const end = objectEnd(words, around);
    return end > 0 && endsWithObject(words.slice(end));
  }
  if (!isTaskVerb(first) && second !== undefined) {
    // "Hope they come": what follows is said of someone else.
    const doer = PERSONS.some((phrase) => startsAt(words, 1, phrase)) && second !== 'one';
    if (FINITE.has(second) || doer) return false;
  }
  return second !== undefined || CHECK_VERBS.has(first) || OTHER_VERBS.has(first);
}

/** Words in "-ing" that are no verb: "everything in the bag", "morning tea". */
const NO_DOING = set(
  ...['everything', 'something', 'anything', 'nothing', 'morning', 'evening', 'during', 'shopping'],
  ...['clothing', 'dressing', 'icing', 'pudding', 'seasoning', 'stuffing', 'building', 'parking'],
  ...[
    'wedding',
    'meeting',
    'spring',
    'string',
    'regarding',
    'concerning',
    'including',
    'according',
  ],
  ...['considering', 'excluding', 'interesting', 'amazing', 'charming', 'disgusting', 'missing'],
);
/** Verbs that say what something brings about, with or without an object. */
const BRINGS_ABOUT = set(
  'makes',
  'means',
  'helps',
  'saves',
  'gives',
  'changes',
  'works',
  'matters',
);
/**
 * True when words say what a doing brings about: "removing the bread makes it cheaper", "returning
 * both gets me how much". After an item and with an object, any word in "-s" is the verb of it.
 */
const bringsAbout = (words: Words, { isItemWord }: Around): boolean =>
  words.some((word, at) => {
    if (at < 2 || isItemWord(word) || !/[^su]s$/u.test(word)) return false;
    const before = words[at - 1] ?? '';
    const next = words[at + 1] ?? '';
    const object =
      DETERMINERS.has(next) ||
      POINTERS.has(next) ||
      isNumber(next) ||
      /^(?:me|us|i|we|you|how|what|nothing|less|more)$/u.test(next);
    return (isItemWord(before) || AWAY.has(before)) && (BRINGS_ABOUT.has(word) || object);
  });

/**
 * "Removing the bread, please", "returning the tea": said for "I'm returning the tea". When more is
 * said of it after its object ("removing the bread was a mistake"), it is spoken of and not asked.
 */
function readDoing(words: Words, around: Around): Reading {
  const at = finiteAt(words, around);
  const said = at > 0 && !(words[at] === 'go' && at === words.length - 1);
  if (said || bringsAbout(words, around)) return around.asked ? QUESTION : TOLD;
  return readPart(['i', 'am', ...words], around);
}

/** Someone met at the till, who can be asked to do something. */
const AT_THE_TILL = set(
  ...['cashier', 'lady', 'man', 'guy', 'girl', 'boy', 'person', 'staff', 'woman', 'gentleman'],
  ...['manager', 'somebody', 'someone', 'anybody', 'anyone', 'everybody', 'everyone'],
);

/**
 * What is said of someone who is named first: "father takes his tea strong", "my neighbour buys two
 * a day", "cashier take the bread off". Null when the words name nobody that way.
 */
function readSomeone(words: Words, around: Around): Reading | null {
  const own = /^(?:my|our)$/u.test(words[0] ?? '') && PEOPLE.has(words[1] ?? '');
  const relayed = own ? readRelayed(words, around) : null;
  if (relayed !== null) return relayed;
  const [first = '', ...after] = own ? words.slice(1) : words;
  const rest = pastGaps(after);
  const [verb = '', object = ''] = rest;
  if (verb === '') return null;
  if (!PEOPLE.has(first)) {
    // "Rahul drinks the tea": a name, with a verb of someone else after it.
    const known = around.isItemWord(first) || isListedVerb(first) || NOT_ASKING.has(first);
    const does = /[^su]s$/u.test(verb) && !around.isItemWord(verb) && !NOT_ASKING.has(verb);
    const follows = DETERMINERS.has(object) || POINTERS.has(object) || around.isItemWord(object);
    return !known && does && follows ? TOLD : null;
  }
  if (around.isItemWord(verb) || isNumber(verb) || PREPOSITIONS.has(verb)) return null;
  if (AT_THE_TILL.has(first)) {
    const asked = isTaskVerb(verb) && !SAME_PAST.has(verb) && !FINITE.has(verb);
    return asked ? readOther(rest, around) : readSaidOf(rest, around, 'person', false);
  }
  // "Kids want two more": a wish of the household, said as the caller's own.
  if (verb === 'want' || verb === 'wants') {
    return readRelayed(['my', first, 'wants', ...rest.slice(1)], around);
  }
  return readSaidOf(rest, around, 'person', false);
}

/** Words that judge an item, said before its name: "lovely fresh bread". */
const JUDGING = set(
  ...['lovely', 'nice', 'good', 'beautiful', 'delicious', 'tasty', 'yummy', 'amazing', 'wonderful'],
  ...['perfect', 'excellent', 'horrible', 'terrible', 'awful', 'disgusting', 'careful', 'poor'],
  ...['fantastic', 'favourite', 'favorite', 'gorgeous', 'funny', 'strange', 'weird', 'interesting'],
  ...['happy', 'glad', 'done', 'brilliant', 'superb', 'decent', 'fresh', 'bad', 'smart', 'cute'],
);

/**
 * What a part does whose first word says at once that it asks for nothing: it judges ("careful with
 * the bread"), tells what is so ("still two coffees") or what was done ("removed the bread").
 */
function readOpening(words: Words, around: Around, wished: boolean): Reading | null {
  const [first = '', second = ''] = words;
  if (second === '') return null;
  if (first.endsWith('ing') && first.length > 5 && !NO_DOING.has(first)) {
    if (!around.isItemWord(first)) return readDoing(words, around);
  }
  // "Quickly remove the tea."
  if ((GAPS.has(first) || first.endsWith('ly')) && isListedVerb(second)) {
    return readPart(words.slice(1), around);
  }
  const counted = words.some(isNumber);
  const asks = around.asked ? QUESTION : TOLD;
  if ((first === 'still' || first === 'already') && counted) return asks;
  if (isPast(first) && !AWAY.has(first)) return TOLD;
  const ends = holds(words, AWAY) || counted || wished;
  if (!ends && JUDGING.has(first)) return asks;
  const listed =
    isListedVerb(first) ||
    NOT_ASKING.has(first) ||
    around.isItemWord(first) ||
    opensWith(words, LISTED_PHRASES) > 0;
  // "Careful with the bread", "happy about the tea": a word and what it is about.
  const about = PREPOSITIONS.has(second) && !PREPOSITIONS.has(first) && !BEFORE_NOUNS.has(first);
  if (!ends && !listed && !isNumber(first) && about) return asks;
  // "My husband also drinks coffee": a verb of someone else, with the one who does it cut off.
  const object = around.isItemWord(second) || DETERMINERS.has(second) || POINTERS.has(second);
  if (/[^su]s$/u.test(first) && !listed && object) return TOLD;
  return null;
}

/** True when what follows "not" is no verb: "not the rice", "not two", "not that one", "not both". */
function isContrast(words: Words, isItemWord: (word: string) => boolean): boolean {
  const [first, ...rest] = pastGaps(words);
  // "Not that keen on the tea": how much, and not which.
  const noun = rest.findIndex((word) => isItemWord(word) || isNumber(word));
  const degree =
    first === 'that' &&
    rest.length > 1 &&
    rest.slice(0, noun).some((word) => PREPOSITIONS.has(word));
  if (degree) return false;
  return (
    words[0] === 'both' ||
    words[0] === 'all' ||
    (first !== undefined &&
      (DETERMINERS.has(first) || isNumber(first) || first === 'everything' || isItemWord(first)))
  );
}

/**
 * The words with the one who speaks or is spoken to put first, where they leave them out: "would
 * like the tea off", "gotta drop the tea", "can take it off now", "should be one". Null when they
 * leave out nobody.
 */
function withSubject(words: Words): Words | null {
  const [first = '', second = ''] = words;
  if ((first === 'got' || first === 'have') && second === 'to') {
    return ['i', 'have', ...words.slice(1)];
  }
  if (!MODALS.has(first)) return null;
  const [does = '', how = '', next = ''] = pastGaps(words.slice(second === 'not' ? 2 : 1));
  if (does === 'be') {
    // "Would be fine without it" speaks of the caller, and "would be better to drop it" does not.
    const ofIt = !/^(?:will|would|shall|may|might)$/u.test(first);
    return [ofIt || (KINDNESS.has(how) && /^(?:to|if)$/u.test(next)) ? 'it' : 'i', ...words];
  }
  const plain =
    isTaskVerb(does) || LEAVES_OUT.has(does) || WANTS.has(does) || AWAY_ROOTS.test(does);
  if (!plain || does.endsWith('ing')) return null;
  const others = /^(?:can|could)$/u.test(first) && does !== 'have' && !/^with/u.test(how);
  return [others ? 'you' : 'i', ...words];
}

/** Openings by which something is not to be done at all: "under no circumstances", "hands off". */
const IN_NO_CASE = phrases(
  ...[
    'under no circumstances',
    'on no account',
    'by no means',
    'in no case',
    'in no way',
    'no way',
  ],
  ...['hands off'],
);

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
  // "Tea nahi chahiye", "remove mat karo", "bread hata do".
  const hindi = readHindi(words, around.asked, around.isItemWord);
  if (hindi !== null) return hindi === 'unwanted' ? UNWANTED : { kind: hindi };
  const tail = phraseAt(words, words.length - 3, POLITE_ENDS);
  if (tail === 3 && words.length > 3) words = words.slice(0, -3);
  // "A bag, please", "no bags": to carry things in, and no goods.
  if (wantsToCarry(words, around)) return ASIDE;
  if (opensWith(words, IN_NO_CASE) > 0) return NEGATION;
  // "No no no bread" says "no bread" more than once.
  while (words[0] === 'no' && words[1] === 'no') words = words.slice(1);
  // "No bread, please", and not "no, the bread".
  if (words[0] === 'no' && words[1] !== undefined) {
    const [, second] = words;
    if (second === 'need') return words[2] === 'for' || words[2] === 'of' ? UNWANTED : NEGATION;
    if (second === 'change' || second === 'changes') return NEGATION;
    // "No one should touch it."
    if (second === 'one' && MODALS.has(words[2] ?? '')) return NEGATION;
    if (second === 'more') return words[2] === 'than' ? BARE : NEGATION;
    if (around.isItemWord(second)) {
      // "No tea is left in the shop" and "no bread at home" tell, and "no tea is needed" wants none.
      const is = words.findIndex((word, at) => at > 1 && /^(?:is|are|was|were)$/u.test(word));
      const missed = holds(words, set('left', 'home', 'house', 'kitchen', 'fridge', 'cupboard'));
      return missed || (is === 2 && !NEEDED.has(words[is + 1] ?? '')) ? TOLD : UNWANTED;
    }
  }
  words = pastLeadIns(words);
  // "One day I will take it back" says "I will take it back one day".
  const time = opensWith(words, TIMES_FIRST);
  if (time > 0 && time < words.length && opensWith(words.slice(time), TIMES_FIRST) === 0) {
    words = [...words.slice(time), ...words.slice(0, time)];
  }
  const [first, second] = words;
  if (first === undefined || onlyHedges(words)) return ASIDE;
  if (exclaims(words, 0) || isForAnotherTime(words, around.isItemWord)) return TOLD;
  // "Take the bread off or leave it", "remove the tea or not": it is left open.
  if (/ or (?:not|no|leave|keep)\b/u.test(words.join(' '))) return QUESTION;
  if (isSpokenOf(words, around)) return TOLD;
  if (first === 'if' || first === 'see' || first === 'i' || first === 'it') {
    const possible = askedIf(words);
    if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
    const wish = wishedIf(words);
    if (wish !== null) return readPart(wish, around);
  }
  if (REASONS.has(first)) return TOLD;
  // "Thanks for removing the bread": what follows was done.
  if (first === 'for' && second?.endsWith('ing') === true && !around.isItemWord(second))
    return TOLD;
  // "Once check the price": one time, and not "once it is checked".
  if (first === 'once' && isTaskVerb(second ?? '')) return readVerb(words.slice(1), around, false);
  if (opensWith(words, SUPPOSING) > 0) return QUESTION;
  // "Without the rice, please."
  const begs = holds(given, set('please', 'kindly'));
  if (first === 'without' && begs && !around.asked && words.some(around.isItemWord)) {
    return UNWANTED;
  }
  if (first === 'with' || first === 'without' || first === 'after' || first === 'before') {
    return QUESTION;
  }
  if (first === 'never' && second === 'mind') return ASIDE;
  // "Mind taking the bread off?", and not "mind the bread".
  if (asksIfMinded(words)) return readMinding(words.slice(1), around);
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
  // "Please to remove it", "better to return it", and not "to remove it is not so easy" or "to save a
  // bit". "To two" and "to the rice" hold no verb.
  const noun = isNumber(second) || DETERMINERS.has(second ?? '') || around.isItemWord(second ?? '');
  if (first === 'to' && second !== undefined && !noun) {
    const asks = isTaskVerb(second) && (given[0] !== 'to' || begs);
    if (asks) return readVerb(words.slice(1), around, false);
    return around.asked ? QUESTION : TOLD;
  }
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
  // "Do take the bread off": the verb after it is said to someone.
  if (first === 'do' && isTaskVerb(second ?? '')) return readVerb(words.slice(1), around, false);
  // "Off it goes", "back they go".
  const leaves = AWAY.has(first) && /^(?:it|that|this|they|those|these)$/u.test(second ?? '');
  if (leaves && !around.asked && /^(?:go|goes|comes?)$/u.test(words[2] ?? '')) return REQUEST;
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
  // "(Take it off, but) not if it is on offer."
  if (first === 'not' && phraseAt(words, 1, CLAUSE_OPENERS) > 0) return QUESTION;
  // "Not having the rice after all": the caller, left out.
  const leftOut = LEAVES_OUT.has(second ?? '') || HAVING.has(plainOf(second ?? ''));
  if (first === 'not' && leftOut && !around.asked) return readCaller(['i', 'am', ...words], around);
  if (first === 'not' || first === 'never') return NEGATION;
  if (first === 'nothing' || first === 'neither') return NEGATION;
  const cleft = readCleft(words, around);
  if (cleft !== null) return cleft;
  if (first === 'have' && second !== undefined) {
    // "Have they removed it?", and not "have the bread removed".
    const person = PERSONS.find((phrase) => startsAt(words, 1, phrase));
    if (person !== undefined && isPast(pastGaps(words.slice(1 + person.length))[0] ?? '')) {
      return QUESTION;
    }
    if (second === 'they' || second === 'you' || second === 'we' || second === 'i') return QUESTION;
  }
  if (askingLead(words) > 0 || mayItBe(words, 'if') > 0 || askedIf(words) !== null) {
    return readQuestion(words, around);
  }
  const whole = withSubject(words);
  if (whole !== null) return readPart(whole, around);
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
  // "Need two more": said for "I need two more".
  if (WANTS.has(first)) return readCaller(['i', ...words], around);
  const opening = readSomeone(words, around) ?? readOpening(words, around, wished);
  if (opening !== null) return opening;
  if (opensWithVerb(words, around)) return readVerb(words, around, false);
  // "Hold the tea for a minute": a verb with its object, and more said of it than that it goes.
  const verb = !NOT_ASKING.has(first) && !BEFORE_NOUNS.has(first) && !isNumber(first);
  const more = verb && !wished && !holds(words, AWAY) && objectEnd(words, around) > 0;
  if (more && !around.isItemWord(first)) return around.asked ? QUESTION : TOLD;
  return readNoun(words, around, wished, begs);
}

/** What the words before a clause of its own do: "take it off when you like". */
function beforeClause(words: Words): Words {
  // "Can you once check the price" and "check it once" say how often.
  const oneTime = (index: number): boolean =>
    words[index] === 'once' &&
    (words[index + 1] === undefined ||
      isTaskVerb(words[index + 1] ?? '') ||
      words[index + 1] === 'please');
  const at = words.findIndex(
    (_word, index) => index > 1 && phraseAt(words, index, CLAUSE_OPENERS) > 0 && !oneTime(index),
  );
  if (at < 0 || askedIf(pastLeadIns(words)) !== null) return words;
  const before = words.slice(0, at);
  // "Find out from the cashier if the price is right."
  if (holdsPhrase(before, phrases('find out'))) return words;
  const last = before.at(-1) ?? '';
  // "See if they can", "I was wondering if", "check whether it is right": the clause says what is
  // asked. "Check the price if it is over fifty" hangs on it.
  const checks = holds(before, CHECK_VERBS);
  const whether = holds(words.slice(at), set('right', 'correct', 'wrong', 'okay', 'same', 'true'));
  const ofPrice = holds(before, REVIEWED) && !whether;
  const asks = holds(before, set('see', 'wondering', 'wonder', 'mind', 'know'));
  // "Ask them if", and not "ask them to remove it if".
  const asking = before.lastIndexOf('ask');
  const whom = phraseAt(before, asking + 1, PERSON_OBJECTS);
  const asksThem = asking >= 0 && asking + 1 + whom === before.length;
  // "It would help if they did", "I think it is best if it goes".
  const [opens = '', next = ''] = pastLeadIns(before);
  const itself = opens === 'it' || (next === 'it' && !isTaskVerb(opens));
  if (asks || asksThem || itself || (checks && !ofPrice)) {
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
  // "If she has a minute, could she take it off?" is as polite as "could she take it off?".
  const supposed =
    before?.kind === 'question' &&
    opensWith(before.words, SUPPOSING) > 0 &&
    !isPoliteClause(before.words);
  if (supposed && MODALS.has(modal) && set('i', 'we', 'he', 'she').has(person)) return true;
  // "Would you take it off if you were me?"
  const asIf = words.findIndex((_word, at) => startsAt(words, at, ['if', 'you', 'were']));
  if (asIf > 0 || holdsPhrase(words, phrases('in my place'))) return true;
  const main = beforeClause(words);
  const depends = setsCondition(words.slice(main.length));
  // "If I ask them, will they take it off?", "will they take it off if I ask?".
  const theirs = set('will', 'would').has(modal) && person !== 'you' && !isCaller([person]);
  if (theirs) return supposed || depends || holds(words, LATER);
  if (!set('can', 'could', 'may').has(modal)) return false;
  if (isCaller([person])) return holds(words, LATER) || depends;
  // "Can the bread be returned later?", "can it go back if it is stale?": whether that is allowed.
  // "Can they take it off later?" and "can it be taken off if it is over fifty?" ask for it.
  const asked = PERSONS.some((phrase) => startsAt(pastLeadIns(words), 1, phrase));
  const givesBack = holds(main, set('back', 'returned', 'exchanged', 'refunded'));
  return !asked && (holds(words, LATER) || (depends && givesBack));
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
  /** True when a mark that ends a sentence follows it. */
  ends: boolean;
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
      ends: false,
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
      // "Two breads, please.": the polite word goes with what it is said of.
      const begs = /^(?:please|kindly)$/u.test(tokens[at + 1]?.text ?? '');
      const closes = begs && (tokens[at + 2]?.kind ?? 'break') === 'break';
      if (closes && token.text === ',' && current?.tokens.length !== 0) continue;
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
      if (/^[.?!]$/u.test(token.text)) {
        const ended = parts.findLast((part) => part.tokens.length > 0);
        if (ended !== undefined) ended.ends = true;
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
    // "Make it so there is only one": what follows says how it is to be.
    const verb = before === 'it' ? (current?.tokens.at(-2)?.text ?? '') : '';
    const last = (tokens[at + 1]?.kind ?? 'break') === 'break';
    const degree =
      token.text === 'so' &&
      (/^(?:much|many|kind|good|nice|far|long)$/u.test(after) ||
        // "The label says so."
        (last && /^(?:says?|said)$/u.test(before)) ||
        (/^(?:make|set|fix|sort|change|get)$/u.test(verb) && !isTaskVerb(after)) ||
        (/^(?:is|are|was|were|not)$/u.test(before) && !goesOnAfterSo(after)));
    // "My sister is also staying", "we will also need two": the word stands inside its clause.
    const inside =
      token.text === 'also' &&
      (MODALS.has(before) ||
        PEOPLE.has(before) ||
        /^(?:is|are|am|was|were|has|have|had|i|we|they|he|she|you|it|to|do|does)$/u.test(before));
    const joins =
      token.kind === 'word' &&
      JOINS.has(token.text) &&
      !degree &&
      !inside &&
      !(token.text === 'but' && ALL_BUT.has(before));
    if (joins && current !== undefined && current.tokens.length > 0) {
      if (token.text === 'and') leaveOutBoth(current.tokens, isItemWord);
      next(token.text);
      if (token.text === 'because' || token.text === 'cos') parts.at(-1)?.tokens.push(token);
      continue;
    }
    // "We have tea at home, so no tea": the comma before the word changes nothing.
    const goesOn = parts.length > 1 && tokens[at - 1]?.text === ',';
    if (joins && goesOn && /^(?:so|but|and)$/u.test(token.text)) {
      parts.pop();
      open(token.text);
      continue;
    }
    current?.tokens.push(token);
  }
  return parts.filter((part) => part.tokens.length > 0);
}

/**
 * The clauses of a part, also where no mark parts them, with each short form written out. `earlier`
 * are the parts before it.
 */
function cutClauses(
  cut: Cut,
  isItemWord: (word: string) => boolean,
  earlier: readonly Cut[],
): readonly Cut[] {
  const written = tokensWrittenOut(cut.tokens, isItemWord);
  const words = written.map((token) => token.text);
  const before = earlier.flatMap(({ tokens }) => tokens.map(({ text }) => text));
  const starts = [0, ...clauseStarts(words, isItemWord, before)];
  return starts.map((from, index) => ({
    tokens: [...tokensWrittenOut(written.slice(from, starts[index + 1]), isItemWord)],
    asked: cut.asked && index === starts.length - 1,
    ends: cut.ends && index === starts.length - 1,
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
const AFTER_WANTING = set(
  ...['now', 'still', 'though', 'myself', 'very', 'much', 'too', 'a', 'lot', 'after', 'again'],
);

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
/**
 * Words by which the caller asks, right after a request, what is best or what was heard: "should
 * I", "is that what you heard?", "did I say that?".
 */
const ASKING_OPINION =
  /^(?:so )?(?:what do you (?:think|say|suggest)|(?:should|shall) (?:i|we)|(?:is|was) (?:that|it|this) (?:what|right|correct)|is (?:it|that)(?: not)?$|did (?:i|you|they) (?:just |really |even )?(?:say|ask|hear|mean|tell))\b/u;

/** Those who are the caller's own with no "my" before them, and a doctor, who is not at the till. */
const OWN_BY_NAME =
  /^(?:mummy|papa|amma|appa|dadi|nani|mother|father|mum|mom|mommy|dad|daddy|grandma|grandpa|granny|doctor|nurse)$/u;
/** True when the person named last is of the caller's own: not in "mum heard the cashier". */
function endsWithOwn(words: Words): boolean {
  const at = words.findLastIndex((word) => PEOPLE.has(word) || OWN_BY_NAME.test(word));
  return OWN_BY_NAME.test(words[at] ?? '') || /^(?:my|our)$/u.test(words[at - 1] ?? '');
}
/** True when words name someone of the caller's own, and nobody at the till: "my wife", "the doctor". */
const namesOwn = (words: Words): boolean =>
  words.some(
    (word, at) =>
      OWN_BY_NAME.test(word) || (/^(?:my|our)$/u.test(word) && PEOPLE.has(words[at + 1] ?? '')),
  );

/** True for a request that someone of the caller's own makes: "my wife says", "my son wants". */
function isRelayed(part: Part, before: Part | undefined): boolean {
  const said = /^(?:says?|said|saying|thinks|feels)$/u.test(before?.words.at(-1) ?? '');
  const asks = /^(?:my|our|he|she|they) .*\b(?:wants|asking)\b/u.test(part.words.join(' '));
  return (
    (asks && namesOwn([...(before?.words ?? []), ...part.words])) || (before !== undefined && said)
  );
}

/** Verbs by which someone says something, in the forms that tell it. */
const TELLS_WORDS =
  /^(?:said|says|saying|replied|replies|told|tells|telling|(?:ask|shout|yell|scream|repeat|suggest|insist|announc)(?:s|es|ed|ing))$/u;
/** The same in their plain form, and "read": they tell it in "I heard someone shout", "they say". */
const TELLS_WORDS_PLAIN = set(
  ...['say', 'ask', 'shout', 'yell', 'scream', 'repeat', 'suggest', 'insist', 'read', 'reads'],
);
const BEING = set('is', 'are', 'am', 'was', 'were', 'been');
/** Small words between someone and the verb of what they say: "has just told me". */
const BEFORE_SAYING = set(
  ...[...BEING, 'has', 'have', 'had', 'keeps', 'keep', 'kept', 'did', 'does', 'do', ...MODALS],
  ...[...GAPS, ...HABITS],
);
/** Small words after it: "she told the cashier that", "he shouted at me". */
const AFTER_SAYING = set(
  ...['to', 'at', 'the', 'me', 'us', 'him', 'her', 'them', 'you', 'that', 'this', 'it', 'so'],
  ...['again', 'out', 'loud', 'loudly', 'earlier', 'before', 'yesterday'],
);

/**
 * True when a part ends in the words by which something is quoted that someone else said: "the
 * cashier said", "that is what she told me", "I heard someone shout". Not of the caller ("I said"),
 * nor of someone of theirs, whose wish is passed on. `before` are the parts that stand before it.
 */
function quotesOther(part: Part | undefined, before: readonly Part[]): boolean {
  if (part === undefined || part.kind === 'request') return false;
  const { kind, words } = part;
  if (quotesOtherInHindi(words)) return true;
  if (startsAt(words, 0, ['according', 'to'])) {
    return holds(words, set(...PEOPLE, 'him', 'her', 'them')) && !namesOwn(words);
  }
  const at = words.findLastIndex((word) => TELLS_WORDS.test(word) || TELLS_WORDS_PLAIN.has(word));
  const verb = words[at] ?? '';
  const closes = (word: string): boolean => AFTER_SAYING.has(word) || PEOPLE.has(word);
  if (at < 0 || !words.slice(at + 1).every(closes)) return false;
  // "(Drop the rice), said the cashier."
  if (at === 0) return /^(?:said|says)$/u.test(verb) && holds(words, PEOPLE) && !namesOwn(words);
  // "Could you repeat that": the plain form tells nothing there.
  if (TELLS_WORDS_PLAIN.has(verb) && kind !== 'told' && kind !== 'bare') return false;
  // "Like she said": the caller says the same. "Nobody asked me" gives a reason.
  if (/^(?:just |exactly )?(?:like|as)\b/u.test(words.join(' '))) return false;
  const asks = /^(?:told|tell|ask)/u.test(verb);
  if (asks && holds(words.slice(0, at), set('nobody', 'not', 'never'))) return false;
  let end = at;
  while (BEFORE_SAYING.has(words[end - 1] ?? '')) end -= 1;
  // "I was told": it is someone else who told it.
  const passive = /^(?:told|asked)$/u.test(verb) && holds(words.slice(end, at), BEING);
  if (passive) return true;
  const speaker = words.slice(0, end);
  const who = speaker.at(-1) ?? '';
  // "Since you asked": how the caller closes a request.
  if (who === 'you' && verb.startsWith('ask')) return false;
  // "I just wanted to ask", "my wife wants me to say", and not "the cashier wanted to ask".
  if (who === 'to') {
    const others = holds(speaker, PEOPLE) || holds(speaker, set('he', 'she', 'they'));
    return others && !holds(speaker, set('i', 'we', 'me', 'us')) && !endsWithOwn(speaker);
  }
  const spokenOf = /^(?:he|she|they)$/u.test(who);
  // "The label says so" gives a reason, and "the cashier said so" tells what someone wants.
  if (words.at(-1) === 'so' && !spokenOf && !PEOPLE.has(who)) return false;
  const theirs = spokenOf && namesOwnLast(before.flatMap((one) => one.words));
  return who !== '' && !isCaller([who]) && !endsWithOwn(speaker) && !theirs;
}

/**
 * True when the words after a part say that someone else said it: "remove the bread, she said".
 * What such words quote is what follows them in their sentence, and else what stands before.
 */
function isQuotedAfter(parts: readonly Part[], cuts: readonly Cut[], at: number): boolean {
  let next = at + 1;
  while (parts[next]?.kind === 'aside' || cuts[next]?.joined === true) next += 1;
  if (!quotesOther(parts[next], parts.slice(0, next))) return false;
  const follows = parts[next + 1];
  const asks = follows?.kind === 'request' || follows?.kind === 'bare';
  return !asks || cuts[next]?.ends === true || cuts[next + 1]?.joined === true;
}

/** True for a request that opens with a verb in "-ing" and does not beg: "returning the bread". */
const opensDoing = ({ words }: Part): boolean => {
  const [first = ''] = pastLeadIns(words);
  const begs = holds(words, set('please', 'kindly'));
  return first.endsWith('ing') && !NO_DOING.has(first) && !begs;
};
/**
 * "How does that work here?", "who do I ask?", "is that allowed?", "that was a mistake": said of
 * what stands right before. "Is that okay?" asks for it.
 */
const SAID_OF_IT =
  /^(?:so )?(?:(?:how|what|where|who|when) (?:do|can|could|should|must|would) (?:i|we|one|you)\b|(?:how|why|when|what|where|who|does|did)(?: \w+){1,4} (?:that|it|this)\b|(?:is|was|would|will|does|did) (?:that|it|this) (?!possible|okay|fine|all right|be (?:possible|okay|fine|all right))|(?:that|it|this) (?:was|would|will|seems|sounds)\b)/u;

/**
 * The parts, without the requests that the caller does not make their own: "my wife says remove the
 * rice, but I want it", "my son wants two more, do not give him", "take the rice off, should I".
 */
function withObjections(
  parts: readonly Part[],
  cuts: readonly Cut[],
  isItemWord: (word: string) => boolean,
): readonly Part[] {
  /** True while what is said is what someone else said: "remove the bread and the tea". */
  let quoted = false;
  return parts.map((part, at) => {
    const cut = cuts[at];
    const ended = cuts[at - 1]?.ends === true;
    const quotes = !ended && quotesOther(parts[at - 1], parts.slice(0, at - 1));
    quoted = (quotes && cut?.concludes !== true) || (quoted && cut?.joined === true);
    const asks = part.kind === 'request' || part.kind === 'bare';
    if (asks && (quoted || isQuotedAfter(parts, cuts, at))) {
      return { ...part, kind: 'told', unwanted: false };
    }
    if (part.kind !== 'request') return part;
    const later = parts.slice(at + 1);
    // "Is that what you heard" is two parts, and one question.
    const after = pastLeadIns(later.flatMap(({ words }) => words)).join(' ');
    const asksBack = /\b(?:should|shall) (?:i|we)$/u.test(part.words.join(' '));
    // "Returning the bread, how does that work here?"
    const spokenOf = opensDoing(part) && cut?.ends !== true && SAID_OF_IT.test(after);
    // "How much is it, without the rice please?"
    const beside = [parts[at - 1], later[0]].some((one) => one?.kind === 'question');
    const without = part.unwanted && part.words[0] === 'without' && beside;
    if (asksBack || spokenOf || without || ASKING_OPINION.test(after)) {
      return { ...part, kind: 'question', unwanted: false };
    }
    const relayed = isRelayed(part, parts[at - 1]);
    // "I changed my mind about the tea, I want it after all."
    const turned = part.words.includes('mind');
    const goes =
      part.unwanted ||
      part.words.some((word) => AWAY_ROOTS.test(word) || AWAY_VERBS.has(word) || AWAY.has(word));
    const objects = later.some((one, index) => {
      const same = one.items.length === 0 || one.items.some((id) => part.items.includes(id));
      if (!same) return false;
      const opposed = relayed || turned || cuts[at + 1 + index]?.opposed === true;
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
    // "That is not my rice" says whose the rice is, and "it is not the rice" that it is something else.
    const whose = /^(?:my|our)$/u.test(words[at + 1] ?? '') && FINITE.has(words[at - 1] ?? '');
    // "Is there not an offer on the tea": it is the offer that is denied.
    const noun = words.slice(at + 1).find((one) => !DETERMINERS.has(one)) ?? '';
    // "All but one of the coffees" and "instead of two coffees" leave out a number, not the coffee.
    const leaves =
      ((LEAVING_OUT.has(word) || (word === 'but' && ALL_BUT.has(words[at - 1] ?? ''))) &&
        !isNumber(words[at + 1])) ||
      ((startsAt(words, at, ['instead', 'of']) || startsAt(words, at, ['rather', 'than'])) &&
        !isNumber(words[at + 2])) ||
      (word === 'not' &&
        !whose &&
        !REVIEWED.has(noun) &&
        isContrast(words.slice(at + 1), around.isItemWord));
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
  const told = pastLeadIns(before.words);
  // "The girl took it off and put it back on again": the same one did both.
  const [whose = '', who = ''] = told;
  const other =
    opensWith(told, OTHERS) > 0 || PEOPLE.has(whose) || (DETERMINERS.has(whose) && PEOPLE.has(who));
  if (SAME_PAST.has(first) && (!object || (other && told.some(isPast)))) return true;
  const planned = told.some(
    (word, at) => set('would', 'will', 'to').has(word) && isTaskVerb(told[at + 1] ?? ''),
  );
  // "I had them check the tea and take it off": both were done.
  const hadThem = told.some((word, at) => {
    const whom = /^(?:had|let|made)$/u.test(word) ? phraseAt(told, at + 1, PERSON_OBJECTS) : 0;
    return whom > 0 && isTaskVerb(told[at + 1 + whom] ?? '');
  });
  return hadThem || (planned && !isCaller(told));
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
    { ...cut, tokens: cut.tokens.slice(0, at), asked: false, ends: false },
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

/**
 * True when a request with a question mark is one of the polite forms that ask for something to be
 * done: "can you take it off?", "take it off, would you?", "I'd like it removed?", "please?".
 */
function asksPolitely(given: Words): boolean {
  if (holds(given, set('please', 'kindly'))) return true;
  const words = pastLeadIns(without(given, POLITE));
  const [first = ''] = words;
  if (/\b(?:can|could|will|would) (?:you|they|we|i)$/u.test(words.join(' '))) return true;
  if (MODALS.has(first) || QUESTION_WORDS.has(first) || askedIf(words) !== null) return true;
  if (asksIfMinded(words)) return true;
  return isCaller(words) || WANTS.has(first) || asksPolitelyInHindi(words);
}

/** True for a part that only names a price or an offer: "the offer", "the bread price". */
const namesOffer = (part: Part | undefined): boolean =>
  part !== undefined &&
  part.kind !== 'request' &&
  part.kind !== 'negation' &&
  holds(part.words, REVIEWED) &&
  !part.words.some((word) => QUESTION_WORDS.has(word) || MODALS.has(word));

/** The parts of a sentence, in order, with what each does and the items it names. */
export function partsOf(tokens: readonly Token[], items: readonly ItemWords[]): readonly Part[] {
  const naming = namingWords(items);
  const isItemWord = (word: string): boolean => naming.has(stem(word));
  const nouns = nounsOf(items);
  const parts: Part[] = [];
  const clauses = cutParts(tokens, isItemWord).flatMap((cut, at, all) =>
    cutClauses(cut, isItemWord, all.slice(0, at)),
  );
  const cuts = shareAway(clauses, isItemWord).flatMap((cut) => cutUnwanted(cut, isItemWord));
  let corrected = false;
  /** How many words such as "no" and "sorry" stand right before the part. */
  let corrections = 0;
  let topic = false;
  /** True while the sentence holds a request that is worded as a polite question. */
  let politely = false;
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
      ownTold: before?.kind === 'told' && namesOwnLast(before.words),
      takingTold: parts.some((part) => part.kind === 'told' && tellsOfTaking(part.words)),
      unwantedTold: parts.some((part) => part.unwanted),
      reviewTold: parts.some((part) => part.kind === 'told' && holds(part.words, REVIEWED)),
      offerNamed: namesOffer(parts.findLast(({ kind }) => kind !== 'aside')),
    };
    const goesOn = goesOnChecking(words, before, around);
    const main = beforeClause(words);
    const said = goesOn ? REQUEST : readPart(main, around);
    const onlyIf = asksHowItWouldBe(words, cut.runsOn ? before : undefined);
    const read = ((): Reading => {
      if (cut.joined && continuesReport(words, before, isItemWord)) return TOLD;
      if (alsoNot !== null) return UNWANTED;
      if (onlyIf && said.kind === 'request') return QUESTION;
      // "Remove the bread?" asks whether, and "can you remove the bread?" asks for it.
      if (cut.asked && said.kind === 'request' && !(politely || asksPolitely(words))) {
        return QUESTION;
      }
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
    // "Can you take the bread off and make the coffee one?": the first one asks for both. "Could
    // you, um, take one off?" goes on after the mark.
    const goesOnAsking = reading.kind === 'aside' && MODALS.has(pastLeadIns(words)[0] ?? '');
    const asksNow = (reading.kind === 'request' && asksPolitely(words)) || goesOnAsking;
    politely = !cut.ends && (politely || asksNow);
    const opensCorrecting =
      opensWith(words, CORRECTION_PHRASES) > 0 || CORRECTIONS.has(words[0] ?? '');
    // "Take the bread off once the tea is checked": the tea is no part of what is asked. "Take it
    // off if the bread is stale" says only there what "it" is.
    const ofMain = namesIn(main, around);
    const names = ofMain.named.size > 0 ? ofMain : namesIn(words, around);
    // "Everything is fine except the tea" tells of the tea.
    const tellsOfOne = reading.kind === 'told' && holds(words, LEAVING_OUT);
    const named = tellsOfOne ? new Set([...names.named, ...names.leftOut]) : names.named;
    const leftOut = tellsOfOne ? new Set<string>() : names.leftOut;
    // "Take it off if it is over a hundred rupees": what it depends on is no part of the request.
    const wants = reading.kind === 'request' || reading.kind === 'bare';
    const depends = wants && main.length < words.length;
    corrections += words.slice(0, words.length - pastLeadIns(words).length).filter(corrects).length;
    parts.push({
      tokens: depends ? written.slice(0, main.length) : written,
      words: depends ? main : words,
      kind: reading.kind,
      naming: named,
      items: bestItems(items, named),
      leftOut: bestItems(items, leftOut),
      unwanted: reading.unwanted === true,
      corrects: parts.length > 0 && (corrected || opensCorrecting),
      replaces: parts.length > 0 && corrections > 1,
      conditional: wants && (hangsInHindi(words) || setsCondition(words.slice(main.length))),
      joined: cut.joined,
      concludes: cut.concludes,
      wished: holds(words, WISHING_WORDS) || (cut.concludes && before?.kind !== 'question'),
      goesOn,
    });
    // A part that is nothing but "no" or "sorry" takes back what stands before it.
    corrected =
      reading.kind === 'aside' &&
      holds(words, TAKING_BACK) &&
      words.every((word) => TAKING_BACK.has(word) || isFiller(word) || word === 'i');
    if (!corrected) corrections = 0;
  }
  const read = withConditions(withAskedLists(parts, cuts, isItemWord), cuts);
  return withSuppositions(withObjections(read, cuts, isItemWord), cuts);
}

/** True for a word that takes back the one before it: "no", "sorry", "wait". */
const corrects = (word: string): boolean => CORRECTIONS.has(word);

/** "Remove the bread and the tea?": the mark is on all of the list. */
function withAskedLists(
  parts: readonly Part[],
  cuts: readonly Cut[],
  isItemWord: (word: string) => boolean,
): readonly Part[] {
  return parts.map((part, at) => {
    if (part.kind !== 'request' || asksPolitely(part.words)) return part;
    let last = at;
    const names = (one: Part | undefined): boolean =>
      one?.words.every((word) => DETERMINERS.has(word) || isItemWord(word)) === true;
    while (cuts[last + 1]?.joined === true && names(parts[last + 1])) last += 1;
    return last > at && cuts[last]?.asked === true ? { ...part, kind: 'question' } : part;
  });
}

/**
 * The parts, with what hangs on a condition of its own part marked: "if it is stale, take it off",
 * "remove the bread, unless there is an offer". A condition goes with what follows it in its
 * sentence, and with what stands before it when nothing does.
 */
function withConditions(parts: readonly Part[], cuts: readonly Cut[]): readonly Part[] {
  const hanging = new Set<number>();
  const said = ({ kind }: Part): boolean => kind !== 'aside';
  const parted = (from: number, to: number): boolean =>
    cuts.slice(from, to).some((one) => one.ends);
  for (const [at, part] of parts.entries()) {
    // "The bread and the tea if they are over fifty": both hang on it.
    if (part.conditional && part.kind === 'bare' && cuts[at]?.joined === true) hanging.add(at - 1);
    const words = pastLeadIns(part.words);
    const clause = part.kind === 'question' || part.kind === 'told';
    // "Should the bread be over fifty, take it off", and not "should I take it off".
    const inverted = words[0] === 'should' && !isCaller(words.slice(1)) && !cuts[at]?.asked;
    if (!clause || !(inverted || setsCondition(words))) continue;
    const next = parts.findIndex((later, index) => index > at && said(later));
    const before = parts.slice(0, at).findLastIndex(said);
    const follows = next > 0 && !parted(at, next) && cuts[next]?.joined !== true;
    if (!follows && before >= 0 && !parted(before, at)) hanging.add(before);
    else if (next > 0) hanging.add(next);
  }
  return parts.map((part, at) => {
    const asks = part.kind === 'request' || part.kind === 'bare';
    return hanging.has(at) && asks ? { ...part, conditional: true } : part;
  });
}
