import type { ItemId } from './items.js';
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

const set = (...words: readonly string[]): ReadonlySet<string> => new Set(words);
const phrases = (...all: readonly string[]): readonly (readonly string[])[] =>
  all.map((phrase) => phrase.split(' '));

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

/** Small words at the start of a part, which say nothing of what follows. */
const FILLERS = set(
  ...['um', 'umm', 'uh', 'uhh', 'er', 'erm', 'hmm', 'mm', 'ah', 'oh', 'so', 'okay', 'well', 'hey'],
  ...['hi', 'hello', 'and', 'but', 'also', 'sorry', 'right', 'now', 'please', 'kindly', 'yes'],
  ...['yeah', 'yep', 'no', 'nope', 'actually', 'basically', 'honestly', 'look', 'listen', 'wait'],
  ...['anyway', 'then', 'plus', 'just', 'maybe', 'perhaps', 'probably', 'possibly', 'like', 'sir'],
  ...['madam', 'miss', 'thanks', 'great', 'fine', 'sure', 'simply', 'first', 'firstly', 'instead'],
  ...['alternatively', 'finally', 'lastly', 'next', 'secondly', 'really', 'hopefully', 'obviously'],
);
/** The same words where they are the verb: "look up whether it was added" asks to be told. */
const FILLERS_AS_VERBS = set(
  ...['like to', 'look up', 'look at', 'look into', 'look over', 'look for', 'look through'],
);
const LEAD_INS = phrases(
  ...['excuse me', 'hold on', 'hang on', 'one second', 'one sec', 'one moment'],
  ...['one minute', 'just a second', 'just a moment', 'just a minute', 'a second', 'a moment'],
  ...['by the way', 'you know what', 'you know', 'i mean', 'i said', 'like i said', 'as i said'],
  ...['the thing is', 'it is just that', 'one thing', 'one more thing', 'one last thing'],
  ...['another thing', 'last thing', 'in that case', 'come to think of it'],
  ...['first of all', 'i told you to', 'what i want is', 'what i need is'],
  ...['all right', 'let me think', 'let me see', 'good morning', 'good evening', 'good afternoon'],
  ...['go ahead and', 'you see', 'for now', 'of course', 'no wait', 'at least', 'at this point'],
);
/** Words that say the caller is not sure. What follows them decides what the part does. */
const HEDGES = phrases(
  ...['i think that', 'i think', 'i guess', 'i suppose', 'i believe', 'i reckon', 'i would say'],
  ...['i feel like', 'i feel'],
);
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
);
/** Polite words that end a part. At its start the same words lead a request in. */
const POLITE_ENDS = phrases('if you can', 'if you could', 'if you would', 'if they can', 'can you');

/** Words that make words without a verb a wish: "just one, please". */
const WISHING_WORDS = set('please', 'just', 'only', 'instead', 'kindly', 'rather');
/** Words by which the caller takes back what was said right before. */
const CORRECTIONS = set('no', 'nope', 'sorry', 'wait', 'oops');
const CORRECTION_PHRASES = phrases('i mean', 'i meant', 'make that', 'or rather', 'scratch that');

/** Someone a request can be put to or made by, as a subject. */
const PERSONS = phrases(
  ...['you', 'they', 'we', 'i', 'he', 'she', 'someone', 'somebody', 'anyone', 'anybody'],
  ...['the cashier', 'the lady', 'the man', 'the guy', 'the girl', 'the person', 'the staff'],
  ...['the gentleman', 'the woman', 'cashier', 'one of you', 'your colleague', 'you guys'],
);
/** The same as an object: "ask them to", "get the cashier to". */
const PERSON_OBJECTS = phrases(
  ...['you', 'them', 'him', 'her', 'someone', 'somebody', 'anyone', 'the cashier', 'the lady'],
  ...['the man', 'the guy', 'the girl', 'the person', 'the staff', 'the gentleman', 'the woman'],
  ...['cashier', 'your colleague', 'you guys'],
);
const isCaller = (person: readonly string[]): boolean => person[0] === 'i' || person[0] === 'we';

const MODALS = set('can', 'could', 'would', 'will', 'may', 'might', 'shall', 'should', 'must');
/** Words between a subject and its verb that change nothing. */
const GAPS = set(
  ...['now', 'just', 'still', 'already', 'also', 'really', 'currently', 'only', 'actually', 'even'],
  ...['probably', 'please', 'kindly', 'possibly', 'maybe', 'perhaps', 'quickly', 'both', 'all'],
  ...['definitely', 'simply', 'then', 'honestly', 'kind', 'sort', 'somehow', 'ever', 'normally'],
);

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

/** Openings that only suppose something. */
const SUPPOSING = phrases(
  ...['suppose', 'supposing', 'imagine', 'say i', 'say we', 'say they', 'let us say', 'assuming'],
  ...['assume', 'what if', 'if', 'unless', 'in case', 'whether', 'provided'],
);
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
);
/** Things the call deals with that are no item, after a verb that would otherwise change one. */
const REQUEST_NOUNS = set('request', 'requests', 'order', 'call', 'alert', 'alerts', 'watch');
/** Verbs that, said of "it" or "that" alone, put the talk aside rather than take an item off. */
const ASIDE_VERBS = set('cancel', 'drop', 'scrap', 'skip', 'forget', 'leave', 'kill', 'scratch');
const POINTERS = set('it', 'that', 'this', 'them', 'those', 'these');
/** Verbs that ask for something to stop or to be taken back. */
const HALT_VERBS = set(
  ...['stop', 'undo', 'reverse', 'quit', 'cease', 'halt', 'avoid', 'prevent', 'refrain', 'restore'],
);
/** Verbs that ask for something to stay, unless a number or a word such as "out" says otherwise. */
const KEEP_VERBS = set('keep', 'leave', 'retain', 'keeping', 'leaving');

/** Words of taking away that stand after their verb: "take it off", "put it back". */
export const AWAY = set('off', 'out', 'away', 'back', 'gone', 'behind');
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
  /^(?:remov|delet|eras|eliminat|discard|subtract|deduct|omit|scrap|ditch|void|chuck|toss|dump|dropp|cancel|axe|exclud)/u;
/** A word of no amount at all: "none", "zero" or a run of zeros. */
export const NOTHING_LEFT = /^(?:none|zero|0+)$/u;

/** True when nothing is what is to go: "remove none of it", and not "drop it to zero". */
const takesNoneAway = (words: readonly string[]): boolean =>
  words.some((word, at) => NOTHING_LEFT.test(word) && words[at - 1] !== 'to') &&
  words.some((word) => AWAY_ROOTS.test(word) || AWAY.has(word));

/** Past forms that do not end in "ed". Said without a wish they tell of something done. */
const IRREGULAR_PAST = set(
  ...['took', 'taken', 'had', 'got', 'gotten', 'gave', 'given', 'bought', 'brought', 'saw', 'seen'],
  ...['heard', 'said', 'told', 'thought', 'knew', 'known', 'came', 'went', 'gone', 'made', 'paid'],
  ...['found', 'left', 'did', 'done', 'was', 'were', 'been', 'meant', 'kept', 'chose', 'chosen'],
  ...['rang', 'rung', 'fell', 'fallen', 'lost', 'sent', 'ate', 'eaten', 'forgot', 'forgotten'],
  ...['threw', 'thrown', 'became', 'held', 'felt', 'spoke', 'wrote', 'written', 'struck'],
);
/** Words that end in "ed" and are no past form. */
const NOT_PAST = set(
  ...['need', 'feed', 'seed', 'weed', 'shed', 'shred', 'bed', 'red', 'speed', 'indeed', 'proceed'],
);
/** Verbs whose past form is the same word: "you set it to one" tells, "set it to one" asks. */
const SAME_PAST = set('set', 'put', 'cut', 'let', 'hit', 'shut', 'read', 'cost');

const isPast = (word: string): boolean =>
  IRREGULAR_PAST.has(word) || (/^[a-z]{2,}ed$/u.test(word) && !NOT_PAST.has(word));

/** Words that make what is so a fact: "the bread is wrong", "one is missing". */
const STATE_WORDS = set(
  ...['wrong', 'missing', 'mine', 'expensive', 'costly', 'overpriced', 'correct', 'incorrect'],
  ...['there', 'here', 'twice', 'many', 'much'],
);

/** What a caller can be told of the bill. Alone, or asked for, they are a question. */
const FACT_NOUNS = set(
  ...['total', 'price', 'prices', 'cost', 'costs', 'amount', 'status', 'list', 'size', 'sizes'],
  ...['weight', 'details', 'quantity', 'quantities', 'sum', 'receipt', 'subtotal', 'discount'],
  ...['discounts', 'offer', 'offers', 'deal', 'deals', 'savings', 'information', 'info', 'balance'],
);
/** Of those, what a caller who wants it wants done: an offer is wanted on the bill. */
const WANTED_NOUNS = set('discount', 'discounts', 'offer', 'offers', 'deal', 'deals');

const WANTS = set('want', 'need', 'require', 'fancy', 'like', 'love', 'prefer', 'wish', 'wants');
const HAVING = set(
  ...['have', 'take', 'keep', 'get', 'buy', 'having', 'taking', 'keeping', 'getting', 'buying'],
  ...['need', 'want', 'needing', 'wanting', 'be', 'pay', 'paying', 'after', 'require', 'going'],
  ...['purchase', 'purchasing', 'carry', 'use'],
);

const UNITS = set('kilo', 'kilos', 'gram', 'grams', 'kg', 'g', 'ml', 'litre', 'litres', 'l');
const DETERMINERS = set(
  ...['the', 'my', 'our', 'your', 'that', 'this', 'those', 'these', 'a', 'an', 'some', 'all'],
  ...['another', 'any', 'every', 'each', 'both', 'half', 'most', 'no', 'their'],
);

/* ------------------------------------------------------------------------------------------ *
 * Reading helpers
 * ------------------------------------------------------------------------------------------ */

type Words = readonly string[];

const startsAt = (words: Words, at: number, phrase: Words): boolean =>
  phrase.every((word, index) => words[at + index] === word);

/** How many words the longest of the phrases takes at a place, or 0. */
function phraseAt(words: Words, at: number, all: readonly Words[]): number {
  let longest = 0;
  for (const phrase of all) {
    if (phrase.length > longest && startsAt(words, at, phrase)) longest = phrase.length;
  }
  return longest;
}
const opensWith = (words: Words, all: readonly Words[]): number => phraseAt(words, 0, all);
const holds = (words: Words, all: ReadonlySet<string>): boolean =>
  words.some((word) => all.has(word));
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

/** The words from the first that is no small word between a subject and its verb. */
function pastGaps(words: Words): Words {
  let at = 0;
  while (GAPS.has(words[at] ?? '')) at += 1;
  return words.slice(at);
}

const tokenOf = (word: string): Token => ({
  kind: /^\p{Nd}+$/u.test(word) ? 'digits' : 'word',
  text: word,
});
const isNumber = (word: string | undefined): boolean =>
  word !== undefined && numberAt([tokenOf(word)], 0) !== undefined;

/** What the reader knows beside the words themselves. */
interface Around {
  /** True when the sentence that the part ends has a question mark. */
  readonly asked: boolean;
  readonly isItemWord: (word: string) => boolean;
  /** The nouns of the items and their units, without the words that tell two items apart. */
  readonly nouns: ReadonlySet<string>;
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

/* ------------------------------------------------------------------------------------------ *
 * What a part does
 * ------------------------------------------------------------------------------------------ */

/**
 * What a verb and its object ask for. `byCaller` is set when the caller would do it: a caller who
 * wants to check something wants to be told it.
 */
function readVerb(given: Words, around: Around, byCaller: boolean): Reading {
  const words = pastGaps(given);
  const [verb, next] = words;
  if (verb === undefined) return ASIDE;
  if (verb === 'not' || verb === 'never') return NEGATION;
  const passed = readPassedOn(words, around);
  if (passed !== null) return passed;

  const possible = askedIf(words);
  if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  if (opensWith(words, CHECK_PHRASES) > 0 || CHECK_VERBS.has(verb)) {
    if (byCaller) return QUESTION;
    const aside = words.findIndex((word) => CLAUSE_WORDS.has(word) || QUESTION_WORDS.has(word));
    // "Check whether the price is right" asks for a check; "check whether it was removed" does not.
    const ofPrice = words.some((word) => FACT_NOUNS.has(word) || word === 'charged');
    return aside > 0 && !ofPrice ? QUESTION : REQUEST;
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
  if (verb === 'go' && (next === 'with' || next === 'for')) return REQUEST;
  if (OTHER_VERBS.has(verb) && !taken) return ASIDE;
  // "Put the coffees together": how they are packed is no change of the bill.
  if (verb === 'put' && object.includes('together')) return ASIDE;
  // "Put my request through", "push it through": it goes on its way, and no line changes.
  if (object.includes('through') && !object.some(around.isItemWord)) return ASIDE;
  if (ASIDE_VERBS.has(verb)) {
    const [first, second] = object;
    const pointed = first === undefined || (POINTERS.has(first) && second === undefined);
    if (pointed && !byCaller) return NEGATION;
    if (holds(object, REQUEST_NOUNS)) return ASIDE;
    if (first !== undefined && first.endsWith('ing') && !around.isItemWord(first)) return NEGATION;
    if (verb === 'forget' && first === 'to') return NEGATION;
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

/** The words after "if you could", "I was wondering if someone could", "see if they can". */
function askedIf(words: Words): { readonly rest: Words; readonly byCaller: boolean } | null {
  const lead = opensWith(words, ASKING_IF);
  if (lead === 0) return null;
  const from = words[lead] === 'that' ? lead + 1 : lead;
  const person = PERSONS.find((phrase) => startsAt(words, from, phrase));
  if (person === undefined) return null;
  const rest = words.slice(from + person.length);
  if (!POSSIBLE.has(rest[0] ?? '') || rest[1] === 'have') return null;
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
 * A task passed on to someone: "ask them to take it off", "have the cashier check it", "ask for a
 * review of the price". Null when the words pass nothing on.
 */
function readPassedOn(words: Words, around: Around): Reading | null {
  const [verb] = words;
  if (verb !== 'ask' && verb !== 'tell' && verb !== 'get' && verb !== 'have' && verb !== 'let') {
    return null;
  }
  const person = PERSON_OBJECTS.find((phrase) => startsAt(words, 1, phrase));
  const rest = words.slice(1 + (person?.length ?? 0));
  if (verb === 'ask' && rest[0] === 'for') {
    return onlyAFact(rest.slice(1), true) ? QUESTION : REQUEST;
  }
  if (verb === 'ask' && rest[0] === 'if') {
    const possible = askedIf(['if', ...rest.slice(1)]);
    return possible === null ? QUESTION : readVerb(possible.rest, around, false);
  }
  if (verb === 'ask' && person === undefined) return QUESTION;
  if (person === undefined) return null;
  if (rest[0] === 'not') return NEGATION;
  if (rest[0] === 'to') return readVerb(rest.slice(1), around, false);
  if (verb === 'ask' || verb === 'tell') return verb === 'tell' ? TOLD : QUESTION;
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
  const rest = withoutAble(words.slice(from + person.length));
  const [verb, next] = rest;
  if (verb === undefined) return ASIDE;
  if (verb === 'mind') return next?.endsWith('ing') === true || next === 'if' ? REQUEST : QUESTION;
  if (WANTS.has(verb) || verb === 'recommend' || verb === 'suggest') return QUESTION;
  return readVerb(rest, around, caller);
}

/** A question by its first word, or a request that is worded as one. */
function readQuestion(words: Words, around: Around): Reading {
  const lead = opensWith(words, ASKING_LEADS);
  if (lead > 0) {
    const rest = words.slice(lead);
    return rest.length === 0 ? QUESTION : readVerb(rest, around, false);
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
  if (words[0] === 'not') return NEGATION;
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
function readUnwanted(given: Words): Reading {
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
  if (rest.length === 0 || rest[0] === 'anything' || rest[0] === 'nothing') return ASIDE;
  if (speaksOfDoing(rest) || holds(rest, FACT_NOUNS)) return NEGATION;
  return UNWANTED;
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
        return readUnwanted(doing.slice(ing === 'interested' && doing[1] === 'in' ? 2 : 1));
      }
      if (doing[1] === 'to' && set('going', 'trying', 'planning', 'looking', 'hoping').has(ing)) {
        return readVerb(doing.slice(2), around, true);
      }
      if (ing === 'asking') return readPassedOn(['ask', ...doing.slice(1)], around) ?? QUESTION;
      if (set('wondering', 'checking', 'thinking', 'hoping', 'calling').has(ing)) return QUESTION;
      if (HAVING.has(ing) && ing !== 'going') return REQUEST;
      return ing.endsWith('ing') && !set('saying', 'telling', 'waiting', 'paying').has(ing)
        ? REQUEST
        : TOLD;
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
        return WANTS.has(next ?? '') ? readUnwanted(pastGaps(rest.slice(1)).slice(1)) : NEGATION;
      }
      const [wish] = rest;
      if (wish === 'rather' || wish === 'sooner') {
        const [person, ...others] = pastGaps(rest.slice(1));
        if (person === 'not')
          return readUnwanted(others.slice(HAVING.has(others[0] ?? '') ? 1 : 0));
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
      if (denied) {
        const [next, ...others] = pastGaps(rest.slice(1));
        if (next === 'be') return readUnwanted(others.slice(1));
        return HAVING.has(next ?? '') ? readUnwanted(others) : NEGATION;
      }
      if (startsAt(rest, 0, ['be'])) return readCaller(['i', 'am', ...rest.slice(1)], around);
      if (startsAt(rest, 0, ['do', 'without']) || startsAt(rest, 0, ['go', 'without'])) {
        return UNWANTED;
      }
      return rest[0] === 'go' || rest[0] === 'keep'
        ? saysNumber(rest, around) || rest[0] === 'go'
          ? REQUEST
          : NEGATION
        : readVerb(rest, around, true);
    case 'can':
    case 'could':
    case 'may':
    case 'might': {
      const [doing, how] = rest;
      if (how === 'without' && set('do', 'go', 'live', 'manage').has(doing ?? '')) return UNWANTED;
      return only || startsAt(rest, 0, ['do', 'with']) || rest.includes('only') ? REQUEST : TOLD;
    }
    case 'should':
    case 'must':
    case 'ought': {
      const next = rest[0] === 'to' ? rest.slice(1) : rest;
      if (denied) return pastGaps(rest.slice(1))[0] === 'have' ? REQUEST : NEGATION;
      if (next[0] === 'have') return isPast(pastGaps(next.slice(1))[0] ?? '') ? TOLD : REQUEST;
      return readVerb(next, around, true);
    }
    case 'do': {
      if (!denied) return readCaller(['i', ...rest], around);
      const [next, ...others] = pastGaps(rest.slice(1));
      if (next === 'think') {
        const inner = readPart(others, around);
        return inner.kind === 'request' && inner.unwanted !== true ? UNWANTED : TOLD;
      }
      if (WANTS.has(next ?? '')) return readUnwanted(others);
      if (next === 'mind') return ASIDE;
      return set('have', 'see', 'know', 'remember', 'understand', 'eat', 'drink', 'recall').has(
        next ?? '',
      )
        ? TOLD
        : NEGATION;
    }
    case 'never':
      return TOLD;
    default:
  }
  if (WANTS.has(verb)) return readWish(after, around);
  if (startsAt(words, 0, ['changed', 'my', 'mind'])) return REQUEST;
  if (isPast(verb) || SAME_PAST.has(verb)) return TOLD;
  if (FACT_VERBS.has(verb) || set('notice', 'hate', 'eat', 'drink', 'live', 'pay').has(verb)) {
    return TOLD;
  }
  return readVerb(words, around, true);
}

/** "You ...": "you set it to one" tells, "you take it off" and "you can take it off" ask. */
function readYou(given: Words, around: Around): Reading {
  const words = pastGaps(given);
  const [verb, ...after] = words;
  const rest = pastGaps(after);
  if (verb === undefined) return ASIDE;
  if (MODALS.has(verb)) {
    if (rest[0] === 'not') return NEGATION;
    if (rest[0] === 'have' && isPast(pastGaps(rest.slice(1))[0] ?? '')) return TOLD;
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
      if (!denied) return subject === 'person' ? readVerb(doing, around, false) : REQUEST;
      if (doing[0] !== 'be') return NEGATION;
      return isPast(pastGaps(doing.slice(1))[0] ?? '') ? NEGATION : UNWANTED;
    }
    case 'can':
    case 'could':
    case 'may':
    case 'might':
      if (denied || next[0] === 'have') return TOLD;
      if (subject === 'person') return readVerb(next, around, false);
      if (next[0] === 'be') return isPast(pastGaps(next.slice(1))[0] ?? '') ? REQUEST : TOLD;
      return next[0] === 'go' || holds(next, AWAY) ? REQUEST : TOLD;
    case 'will':
    case 'would':
      if (counted && !denied) return REQUEST;
      return TOLD;
    case 'has':
    case 'have':
      return next[0] === 'to' && !denied
        ? subject === 'person'
          ? readVerb(next.slice(1), around, false)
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
        return denied || !speaksOfDoing(next) ? ASIDE : REQUEST;
      }
      if (denied && set('needed', 'wanted', 'required', 'necessary').has(state ?? '')) {
        return UNWANTED;
      }
      if (denied || !counted) return TOLD;
      const enough = set('enough', 'plenty', 'fine', 'okay', 'sufficient').has(state ?? '');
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
/** Words that show where the verb of an item or a number stands. */
const FINITE = set(
  ...['is', 'are', 'was', 'were', 'has', 'have', 'had', 'does', 'do', 'did', 'should', 'must'],
  ...['ought', 'can', 'could', 'will', 'would', 'may', 'might', 'need', 'needs', 'goes', 'comes'],
  ...['go', 'says', 'shows', 'looks', 'seems', 'costs', 'keeps', 'cost'],
);

/** Where the verb of words that open with a noun or a number stands, past "I bought" and the like. */
function finiteAt(words: Words, around: Around): number {
  let at = 0;
  while (at < words.length) {
    const word = words[at] ?? '';
    const said = PERSONS.find((phrase) => startsAt(words, at, phrase));
    if (at > 0 && said !== undefined) {
      // "The coffee I was tracking": what the caller did to it is no verb of the item.
      let past = at + said.length;
      while (GAPS.has(words[past] ?? '') || MODALS.has(words[past] ?? '')) past += 1;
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

/** Words that open with an item, a number, or a word that no rule knows. */
function readNoun(words: Words, around: Around, wished: boolean): Reading {
  const at = finiteAt(words, around);
  if (at > 0) {
    const verb = words[at] ?? '';
    const elided = isPast(verb) && !FINITE.has(verb);
    // "The bread taken off, please": a wish without its verb.
    if (elided && wished && (verb === 'taken' || /ed$/u.test(verb))) return REQUEST;
    return readSaidOf(words.slice(at), around, 'thing', words.slice(0, at).some(isNumber));
  }
  const counted = words.some(isNumber);
  if (onlyAFact(words) && !words.includes('to')) return QUESTION;
  if (around.asked && !wished) return QUESTION;
  const enough = holds(words, set('enough', 'plenty'));
  if (!counted && !enough && holds(words, STATE_WORDS)) return TOLD;
  return BARE;
}

/** True when a part that no other rule reads opens with a verb. */
function opensWithVerb(words: Words, around: Around): boolean {
  const [first, second] = words;
  if (first === undefined || isNumber(first) || DETERMINERS.has(first) || UNITS.has(first)) {
    return false;
  }
  if (around.isItemWord(first) || AWAY.has(first)) return false;
  const small = ['of', 'to', 'for', 'in', 'on', 'at', 'by', 'only', 'one', 'less', 'more', 'none'];
  if (small.includes(first)) return false;
  // "Second one", "last one": a place in an order and no verb.
  if (set('second', 'third', 'fourth', 'fifth', 'last', 'other').has(first)) return false;
  return second !== undefined || CHECK_VERBS.has(first) || OTHER_VERBS.has(first);
}

/** True when what follows "not" is no verb: "not the rice", "not two", "not that one", "not both". */
function isContrast(words: Words, around: Around): boolean {
  const [first] = pastGaps(words);
  return (
    words[0] === 'both' ||
    words[0] === 'all' ||
    (first !== undefined &&
      (DETERMINERS.has(first) ||
        isNumber(first) ||
        first === 'everything' ||
        around.isItemWord(first)))
  );
}

/** What the words of one part do, without the polite words and what only leads in to them. */
function readPart(given: Words, around: Around): Reading {
  const polite = without(given, POLITE);
  const wished = holds(given, WISHING_WORDS);
  let words = polite;
  const tail = phraseAt(words, words.length - 3, POLITE_ENDS);
  if (tail === 3 && words.length > 3) words = words.slice(0, -3);
  // "No bread, please", and not "no, the bread".
  if (words[0] === 'no' && words[1] !== undefined) {
    const [, second] = words;
    if (second === 'need') return words[2] === 'for' ? UNWANTED : NEGATION;
    if (second === 'more') return words[2] === 'than' ? BARE : NEGATION;
    if (around.isItemWord(second)) return UNWANTED;
  }
  for (;;) {
    const lead = opensWith(words, LEAD_INS);
    const hedge = opensWith(words, HEDGES);
    if (lead > 0) words = words.slice(lead);
    else if (hedge > 0 && words.length > hedge) words = words.slice(hedge);
    else if (FILLERS.has(words[0] ?? '') && !FILLERS_AS_VERBS.has(words.slice(0, 2).join(' '))) {
      words = words.slice(1);
    } else break;
  }
  const [first, second] = words;
  if (first === undefined) return ASIDE;
  if (first === 'if' || first === 'see' || first === 'i' || first === 'it') {
    const possible = askedIf(words);
    if (possible !== null) return readVerb(possible.rest, around, possible.byCaller);
  }
  if (REASONS.has(first)) return TOLD;
  // "Thanks for removing the bread": what follows was done.
  if (first === 'for' && second?.endsWith('ing') === true && !around.isItemWord(second))
    return TOLD;
  if (opensWith(words, SUPPOSING) > 0) return QUESTION;
  if (first === 'with' || first === 'without' || first === 'after' || first === 'before') {
    return QUESTION;
  }
  if (first === 'never' && second === 'mind') return ASIDE;
  if (first === 'do' && second === 'not') {
    const [third, ...others] = pastGaps(words.slice(2));
    return WANTS.has(third ?? '') ? readUnwanted(others) : NEGATION;
  }
  if (first === 'do' && second === 'something') return REQUEST;
  if (first === 'not' && isContrast(words.slice(1), around)) return ASIDE;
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
  if (other > 0) return readSaidOf(words.slice(other), around, 'person', false);
  const thing = opensWith(words, THINGS);
  if (thing > 0 && (FINITE.has(words[thing] ?? '') || GAPS.has(words[thing] ?? ''))) {
    return readSaidOf(words.slice(thing), around, 'thing', false);
  }
  if (first === 'looks' || first === 'seems' || first === 'sounds' || first === 'apparently') {
    return TOLD;
  }
  if (!opensWithVerb(words, around)) return readNoun(words, around, wished);
  if (isPast(first)) return TOLD;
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
  const at = words.findIndex((word, index) => index > 1 && CLAUSE_WORDS.has(word));
  if (at < 0 || askedIf(words) !== null) return words;
  const before = words.slice(0, at);
  // "See if they can", "ask them if", "I was wondering if": the clause says what is asked.
  const last = before.at(-1) ?? '';
  if (holds(before, set('ask', 'see', 'check', 'wondering', 'wonder', 'mind', 'it', 'know'))) {
    return last === 'off' || last === 'out' ? before : words;
  }
  return before;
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
}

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

/** The parts of the words, each with whether its sentence ended with a question mark. */
function cutParts(tokens: readonly Token[], isItemWord: (word: string) => boolean): Cut[] {
  const parts: Cut[] = [{ tokens: [], asked: false }];
  const next = (): void => {
    if (parts.at(-1)?.tokens.length !== 0) parts.push({ tokens: [], asked: false });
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
    const joins =
      token.kind === 'word' &&
      JOINS.has(token.text) &&
      !(token.text === 'but' && ALL_BUT.has(before));
    if (joins && current !== undefined && current.tokens.length > 0) {
      if (token.text === 'and') leaveOutBoth(current.tokens, isItemWord);
      next();
      if (token.text === 'because' || token.text === 'cos') parts.at(-1)?.tokens.push(token);
      continue;
    }
    current?.tokens.push(token);
  }
  return parts.filter((part) => part.tokens.length > 0);
}

/** Every word by which an item or its unit can be named, as a singular. */
function namingWords(items: readonly ItemWords[]): ReadonlySet<string> {
  return new Set(items.flatMap((item) => [...item.names, ...item.units]));
}

/** Words that leave out what follows them: "everything except the bread". */
const LEAVING_OUT = set('except', 'excluding', 'besides');
/** Words that end such an exclusion inside a part. */
const LEFT_OUT_UNTIL = set('instead', 'rather', 'or');

/** The words of a part that may name an item, and those it leaves out, all as singulars. */
function namesIn(
  words: Words,
  around: Around,
): { readonly named: ReadonlySet<string>; readonly leftOut: ReadonlySet<string> } {
  const named = new Set<string>();
  const leftOut = new Set<string>();
  let out = false;
  for (const [at, word] of words.entries()) {
    // "All but one of the coffees" leaves out a number, and not the coffee.
    const leaves =
      ((LEAVING_OUT.has(word) || (word === 'but' && ALL_BUT.has(words[at - 1] ?? ''))) &&
        !isNumber(words[at + 1])) ||
      startsAt(words, at, ['instead', 'of']) ||
      startsAt(words, at, ['rather', 'than']) ||
      (word === 'not' && isContrast(words.slice(at + 1), around));
    if (leaves) out = true;
    else if (LEFT_OUT_UNTIL.has(word)) out = false;
    else if (itemWord(word) && around.isItemWord(word)) (out ? leftOut : named).add(stem(word));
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

/** The parts of a sentence, in order, with what each does and the items it names. */
export function partsOf(tokens: readonly Token[], items: readonly ItemWords[]): readonly Part[] {
  const naming = namingWords(items);
  const isItemWord = (word: string): boolean => naming.has(stem(word));
  const nouns = nounsOf(items);
  const parts: Part[] = [];
  let corrected = false;
  for (const cut of cutParts(tokens, isItemWord)) {
    const written = tokensWrittenOut(cut.tokens);
    const words = written.map((token) => token.text);
    const around: Around = { asked: cut.asked, isItemWord, nouns };
    const goesOn = goesOnChecking(words, parts.at(-1), around);
    const read = goesOn ? REQUEST : readPart(beforeClause(words), around);
    const reading = read.kind === 'request' ? (readObject(words) ?? read) : read;
    const opensCorrecting =
      opensWith(words, CORRECTION_PHRASES) > 0 || CORRECTIONS.has(words[0] ?? '');
    const { named, leftOut } = namesIn(words, around);
    parts.push({
      tokens: written,
      words,
      kind: reading.kind,
      naming: named,
      items: bestItems(items, named),
      leftOut: bestItems(items, leftOut),
      unwanted: reading.unwanted === true,
      corrects: parts.length > 0 && (corrected || opensCorrecting),
      wished: holds(words, WISHING_WORDS),
      goesOn,
    });
    // A part that is nothing but "no" or "sorry" takes back what stands before it.
    corrected =
      reading.kind === 'aside' &&
      holds(words, TAKING_BACK) &&
      words.every((word) => TAKING_BACK.has(word) || FILLERS.has(word) || word === 'i');
  }
  return parts;
}
