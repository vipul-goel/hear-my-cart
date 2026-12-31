import { followsHindiVerb, insideHindiVerb } from './hindi.js';
import {
  AWAY,
  DETERMINERS,
  FACT_NOUNS,
  GAPS,
  MODALS,
  POINTERS,
  SAME_PAST,
  WANTS,
  isNumber,
  isPast,
  pastLeadIns,
  set,
  startsAt,
  type Words,
} from './sentence-words.js';
import { SIZE_UNITS } from './words.js';

/*
 * Where a new clause begins in words that hold no mark. Speech recognition writes none, so a reason
 * and the request after it arrive as one run: "the tea came by mistake kindly take it out". Without
 * a cut the opening of the run would decide for all of it.
 *
 * A place begins a clause when it could open one (a plain verb with its object, "please", "can you",
 * "how much", "it is", "one coffee is enough") and the words before it wait for nothing more: after
 * "to", "they" or "did somebody" a plain verb belongs to them, and after "I think" so does a whole
 * clause. The cuts only part the words. What each part does is read afterwards.
 */

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** Verbs that ask for something on the bill to be changed, in their plain form. */
const CHANGE_VERBS = set(
  ...['take', 'remove', 'delete', 'drop', 'cancel', 'skip', 'scrap', 'ditch', 'void', 'chuck'],
  ...['toss', 'dump', 'erase', 'omit', 'exclude', 'lose', 'bin', 'strike', 'cross', 'knock', 'cut'],
  ...['pull', 'leave', 'keep', 'put', 'add', 'include', 'give', 'get', 'bring', 'send', 'make'],
  ...['set', 'change', 'fix', 'correct', 'adjust', 'update', 'edit', 'amend', 'alter', 'modify'],
  ...['replace', 'swap', 'switch', 'reduce', 'decrease', 'lower', 'trim', 'halve', 'increase'],
  ...['raise', 'bump', 'apply', 'deduct', 'subtract', 'scan', 'rescan', 'ring', 'return', 'throw'],
  ...['move', 'buy', 'pack', 'eliminate', 'discard', 'substitute', 'revert', 'sort', 'do'],
);
/** True for the plain form of a verb that changes something on the bill. */
export const isChangeVerb = (word: string): boolean => CHANGE_VERBS.has(word);
/** Verbs that ask for something to be looked at, asked, told or left. */
const OTHER_ASKING_VERBS = set(
  ...['check', 'recheck', 'verify', 'review', 'inspect', 'examine', 'investigate', 'look', 'see'],
  ...['confirm', 'compare', 'ask', 'tell', 'let', 'have', 'help', 'inform', 'say'],
  ...['read', 'list', 'show', 'explain', 'repeat', 'calculate', 'count', 'stop', 'undo', 'forget'],
  ...['ignore', 'ensure', 'need', 'want', 'double'],
);
/** True for the plain form of a verb by which a caller asks for something. */
export const isTaskVerb = (word: string): boolean =>
  CHANGE_VERBS.has(word) || OTHER_ASKING_VERBS.has(word);

/** Verbs that are as often a noun: "price check", "the change", "my list". */
const ALSO_NOUNS = set(
  ...['check', 'cut', 'drop', 'change', 'count', 'ring', 'scan', 'list', 'look', 'return', 'help'],
  ...['stop', 'review', 'move', 'read', 'fix', 'double', 'set', 'pack', 'need', 'sort'],
);
/** Verbs that may end a sentence with nothing after them: "the price is wrong, please check". */
const ALONE = set('check', 'recheck', 'verify', 'review', 'remove', 'delete', 'confirm', 'look');
/** What the object of a verb may open with, beside an item, a number or a determiner. */
const OBJECTS = set(
  ...['me', 'us', 'him', 'her', 'everything', 'something', 'anything', 'someone', 'somebody'],
  ...['more', 'less', 'fewer', 'only', 'just', 'its', 'his', 'rid', 'extra', 'up', 'down', 'in'],
  ...['on', 'twice', 'both', 'all', 'none', 'cashier', 'sure', 'not', 'whatever', 'others'],
);
/** What some verbs take after them beside an object. */
const TAKES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['check', set('if', 'whether', 'for', 'again', 'on', 'with', 'what', 'how')],
  ['ask', set('if', 'whether', 'for', 'about')],
  ['tell', set('about', 'what', 'how')],
  ...['reduce', 'decrease', 'lower', 'increase', 'raise', 'cut'].map(
    (verb) => [verb, set('by', 'to')] as const,
  ),
]);
/** What must follow a word for it to be a verb said to someone, and not a noun or a part of one. */
const TAKES_ONLY: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['look', set('at', 'into', 'again', 'over', 'up')],
  ['see', set('if', 'whether', 'to', 'that')],
  ['do', set('one', 'something', 'the')],
  ['have', set('it', 'them', 'the', 'that', 'someone', 'somebody', 'this')],
  ['count', set('the', 'them', 'how', 'my', 'all')],
  ['list', set('the', 'them', 'my', 'all', 'everything')],
  ['double', set('check', 'the')],
]);

/** Someone spoken of by a noun. */
export const PEOPLE = set(
  ...['cashier', 'lady', 'man', 'guy', 'girl', 'boy', 'person', 'staff', 'woman', 'gentleman'],
  ...['manager', 'son', 'daughter', 'wife', 'husband', 'mother', 'father', 'mom', 'mum', 'dad'],
  ...['sister', 'brother', 'friend', 'neighbour', 'neighbor', 'kid', 'kids', 'child', 'children'],
  ...['doctor', 'maid', 'helper', 'driver', 'uncle', 'aunty', 'aunt', 'colleague', 'somebody'],
  ...['someone', 'nobody', 'everybody', 'everyone', 'anybody', 'anyone', 'shopkeeper', 'people'],
  ...['guests', 'grandson', 'granddaughter', 'family', 'cousin', 'grandma', 'grandpa', 'granny'],
  ...['grandmother', 'grandfather', 'mummy', 'papa', 'amma', 'appa', 'dadi', 'nani', 'baby'],
  ...['sons', 'daughters', 'friends', 'neighbours', 'neighbors', 'customer', 'customers', 'nurse'],
);
/** Words that are always the one who does something. */
const SUBJECTS = set('i', 'we', 'they', 'he', 'she');
/** Words that may follow a verb said first, as in a question: "can you", "is it", "are there". */
const ASKED_OF = set(...SUBJECTS, 'you', 'it', 'there', 'someone', 'somebody', 'anyone', 'anybody');

const BE = set('is', 'are', 'was', 'were', 'am', 'be', 'been', 'being');
const HAVE = set('has', 'have', 'had', 'having');
const DO = set('do', 'does', 'did');
/** Words that open a question: "what", "how much". */
export const ASKING_WORDS = set(
  'what',
  'why',
  'how',
  'which',
  'who',
  'whose',
  'whom',
  'when',
  'where',
);
/** Verbs that say or think something: what follows is what is said. */
const SAYING = set(
  ...['say', 'says', 'said', 'saying', 'think', 'thinks', 'thought', 'thinking', 'know', 'knows'],
  ...['knew', 'hope', 'hopes', 'hoping', 'hoped', 'wish', 'feel', 'felt', 'guess', 'suppose'],
  ...['believe', 'hear', 'heard', 'see', 'saw', 'seen', 'notice', 'noticed', 'mean', 'meant'],
  ...['wonder', 'wondering', 'find', 'found', 'remember', 'forget', 'forgot', 'mention', 'sure'],
  ...['mentioned', 'show', 'shows', 'showed', 'tell', 'told', 'ask', 'asked', 'asking', 'confirm'],
  ...['check', 'understand', 'understood', 'seems', 'seem', 'explain', 'afraid', 'certain'],
  ...['promised', 'insisted', 'complained', 'ensure', 'telling', 'wondered', 'watched', 'seeing'],
  ...['checking', 'confirming', 'explaining', 'finding', 'reading', 'showing', 'verify', 'recheck'],
  ...['imagine', 'doubt', 'bet', 'reckon', 'suspect', 'assume', 'assumed', 'presume', 'expect'],
  ...['expected', 'swear', 'promise', 'realise', 'realised', 'realize', 'realized', 'worry'],
);
/** Verbs of having someone do something: "let them take it off", "help me remove it". */
const HAVING_DONE = set(
  ...['let', 'make', 'have', 'help', 'get', 'ask', 'tell', 'want', 'need', 'letting', 'allowing'],
  ...['helping', 'making', 'getting', 'asking', 'telling', 'lets', 'makes', 'helps', 'made', 'had'],
  ...['helped'],
);
/** Those of them by which a caller tells what someone did: "I had them take it off". */
const HAD_DONE = set('had', 'let', 'made');
const HAD_SAID = set('told', 'asked');
/** Verbs that take someone and what is said to them: "tell her I do not want it". */
const TELLS_SOMEONE = set(
  ...['tell', 'tells', 'telling', 'told', 'ask', 'asks', 'asking', 'asked', 'show', 'showed'],
  ...['inform', 'informed', 'remind', 'reminded', 'promised', 'let', 'make', 'made'],
);
const OBJECT_PERSONS = set('me', 'us', 'you', 'him', 'her', 'them');

/** Words that wait for a noun. */
const BEFORE_NOUNS = set(
  ...['the', 'my', 'our', 'your', 'a', 'an', 'every', 'their', 'his', 'its', 'no', 'very', 'so'],
  ...['too', 'such'],
);
const PREPOSITIONS = set(
  ...['of', 'to', 'for', 'at', 'from', 'by', 'with', 'about', 'into', 'onto', 'than', 'per'],
  ...['without', 'except', 'besides', 'after', 'before', 'during', 'like', 'against', 'between'],
);
const LINKS = set(
  ...['and', 'or', 'nor', 'but', 'if', 'whether', 'whenever', 'while', 'because', 'since', 'as'],
  ...['unless', 'once', 'until', 'till', 'although', 'though', 'cos'],
);
const DENYING = set('not', 'never');
/** Verbs that go on with another one: "go check it", "want to", "try", "don't you dare". */
const GOING_ON = set('go', 'come', 'try', 'let', 'make', 'help', 'double', 'dare');

/**
 * Words between a subject and its verb that make it a habit, or say that it was not done after all:
 * "they always add something", "I nearly put it back".
 */
export const HABITS = set(
  ...['always', 'usually', 'often', 'sometimes', 'normally', 'generally', 'nearly', 'almost'],
);

/** Words before a clause that says which one is meant: "everything I bought". */
const MEANT_BY = set(
  ...['everything', 'anything', 'nothing', 'something', 'thing', 'things', 'one', 'ones', 'much'],
  ...['many', 'item', 'items', 'time', 'way', 'reason'],
);
/** What a caller does not need any more: "not needed", "not required". */
export const NEEDED = set('needed', 'wanted', 'required', 'necessary', 'interested');
/** Words after a "no" that takes back what was said: "no the rice", "no leave it". */
const AFTER_NO = set(
  ...['wait', 'sorry', 'not', 'leave', 'do', 'keep', 'i', 'the', 'that', 'make', 'no', 'just'],
  ...['please', 'cancel', 'stop', 'actually'],
);
/** Words that stand before a verb with "please", and go with it. */
const LEADING = set('please', 'kindly', 'just', 'only', 'simply', 'maybe', 'then', 'now');
/** Words in "-ing" that no number belongs to: "my guests are coming three boxes please". */
const TAKES_NOTHING = set(
  ...['coming', 'going', 'visiting', 'staying', 'arriving', 'leaving', 'travelling', 'finishing'],
  ...['fasting', 'waiting', 'morning', 'evening', 'wedding', 'nothing', 'thing', 'anything'],
);
/** What may follow "yeet it", so that the word before "it" is a verb that no list holds. */
const AFTER_IT = set(
  'from',
  'please',
  'for',
  'now',
  'today',
  'too',
  'also',
  'instead',
  'completely',
);

/* ------------------------------------------------------------------------------------------ *
 * The clause so far
 * ------------------------------------------------------------------------------------------ */

/** The words of a run, with the clause that is being read. */
interface Run {
  readonly words: Words;
  /** What was said before them, up to the mark that parts the two. */
  readonly before: Words;
  /** Where the clause says something: past small words and "I think". */
  readonly body: number;
  readonly isItemWord: (word: string) => boolean;
}

/** True for a word that is known to be something else than the plain form of a verb. */
const isNoPlainVerb = (word: string, isItemWord: (word: string) => boolean): boolean =>
  isItemWord(word) ||
  isNumber(word) ||
  neverEnds(word) ||
  /(?:ing|ed|ly|s)$/u.test(word) ||
  [FACT_NOUNS, PEOPLE, AWAY, DETERMINERS, GAPS, POINTERS, SUBJECTS].some((all) => all.has(word)) ||
  set('in', 'on', 'up', 'down', 'over', 'under', 'around', 'near', 'you', 'me').has(word);

/** True when the clause opens with a verb that no list holds, and its object: "yeet the bread". */
function opensWithOther({ words, body, isItemWord }: Run): boolean {
  const next = words[body + 1] ?? '';
  const named = DETERMINERS.has(next) && isItemWord(words[body + 2] ?? '');
  return (named || POINTERS.has(next)) && !isNoPlainVerb(words[body] ?? '', isItemWord);
}

/** True for a word that is a verb in some form, wherever it is not used as a noun. */
function isVerb(run: Run, at: number): boolean {
  const { words, isItemWord } = run;
  const word = words[at] ?? '';
  // What stands before the first word of a clause says nothing of it: "no forget it".
  const before = at === run.body ? '' : (words[at - 1] ?? '');
  if (isItemWord(word) || BEFORE_NOUNS.has(before)) return false;
  if (ALSO_NOUNS.has(word) && FACT_NOUNS.has(before)) return false;
  if (at === run.body && opensWithOther(run)) return true;
  // "Before I pay", "to save a bit": what follows someone, or an opening "to", is the verb.
  const doer = SUBJECTS.has(before) || (before === 'you' && words[at - 2] !== 'thank');
  if ((doer || (before === 'to' && at === run.body + 1)) && !GAPS.has(word)) return true;
  return (
    isPast(word) ||
    isTaskVerb(word) ||
    MODALS.has(word) ||
    WANTS.has(word) ||
    SAYING.has(word) ||
    BE.has(word) ||
    HAVE.has(word) ||
    DO.has(word) ||
    set('looks', 'costs', 'needs', 'comes', 'goes', 'keeps', 'taking', 'call', 'hurry').has(word)
  );
}

/** True when a verb stands from one place up to another. */
function holdsVerb(run: Run, from: number, to: number): boolean {
  for (let at = from; at <= to; at += 1) if (isVerb(run, at)) return true;
  return false;
}

/** True for "what a costly tea", which asks nothing. */
export const exclaims = (words: Words, at: number): boolean =>
  words[at] === 'what' && (words[at + 1] === 'a' || words[at + 1] === 'an');

/** Where the last question word of the clause stands that still waits for its verb, or -1. */
function waitingQuestion(run: Run, last: number): number {
  if (exclaims(run.words, run.body)) return -1;
  for (let at = last; at >= run.body; at -= 1) {
    if (ASKING_WORDS.has(run.words[at] ?? '')) return at;
    if (isVerb(run, at)) return -1;
  }
  return -1;
}

/** True when the clause opened with "can", "did" or "have they", and its own verb is still to come. */
function waitsForVerb(run: Run, last: number): boolean {
  const { words, body } = run;
  for (let at = last; at >= body; at -= 1) {
    const word = words[at] ?? '';
    if (MODALS.has(word) || DO.has(word) || HAVE.has(word)) {
      const before = words[at - 1] ?? '';
      // "Do one thing", "have it checked": said to someone, with an object of its own.
      const own = (word === 'do' || word === 'have') && !ASKING_WORDS.has(before);
      if (own && !ASKED_OF.has(words[at + 1] ?? '')) return false;
      const inverted = at === body || ASKING_WORDS.has(before) || LINKS.has(before);
      return inverted || waitingQuestion(run, at - 1) >= 0 || ASKED_OF.has(words[at + 1] ?? '');
    }
    if (isVerb(run, at)) return false;
  }
  return false;
}

/** True when the clause asks to be told something, or says what is not to be done. */
function asksOrDenies({ words, body }: Run): boolean {
  const first = words[body] ?? '';
  const second = words[body + 1] ?? '';
  if (first === 'do') return true;
  if (exclaims(words, body)) return false;
  if (ASKING_WORDS.has(first) || BE.has(first) || DO.has(first) || first === 'has') return true;
  if (PREPOSITIONS.has(first) && ASKING_WORDS.has(second)) return true;
  if (startsAt(words, body, ['tell', 'me'])) return true;
  return set('any', 'anything', 'keep', 'leave', 'never', 'if', 'suppose', 'say').has(first);
}

/** True when the clause asks for something to be done. */
function asksForDoing({ words, body }: Run): boolean {
  const first = words[body] ?? '';
  if (MODALS.has(first) || isTaskVerb(first)) return true;
  const rest = words.slice(body + 1).find((word) => !GAPS.has(word)) ?? '';
  return (first === 'i' || first === 'we') && (WANTS.has(rest) || rest === 'would');
}

/** The last word before a place that is no small word, or -1 when the clause says nothing yet. */
function lastWord({ words, body }: Run, at: number): number {
  let last = at - 1;
  while (last >= body && (GAPS.has(words[last] ?? '') || HABITS.has(words[last] ?? ''))) last -= 1;
  return last >= body ? last : -1;
}

/* ------------------------------------------------------------------------------------------ *
 * What the words before a place still wait for
 * ------------------------------------------------------------------------------------------ */

/** True when a word can never end a clause: "the", "to", "if", "can", "is", "not". */
const neverEnds = (word: string): boolean =>
  BEFORE_NOUNS.has(word) ||
  PREPOSITIONS.has(word) ||
  LINKS.has(word) ||
  ASKING_WORDS.has(word) ||
  MODALS.has(word) ||
  BE.has(word) ||
  DO.has(word) ||
  HAVE.has(word) ||
  DENYING.has(word);

/** Where the verb stands whose object is the person at a place: "ask them", "let the lady". */
function verbBefore({ words }: Run, person: number): string {
  const word = words[person] ?? '';
  if (!OBJECT_PERSONS.has(word) && !PEOPLE.has(word) && word !== 'it') return '';
  const before = words[person - 1] ?? '';
  return DETERMINERS.has(before) ? (words[person - 2] ?? '') : before;
}

/** True when the person whom words name last is the caller's own: "my wife", and not "the lady". */
export function namesOwnLast(words: Words): boolean {
  const named = words.findLastIndex((word) => PEOPLE.has(word));
  return /^(?:my|our)$/u.test(words[named - 1] ?? '');
}

/**
 * "My wife says take the rice off", "my mother is saying one coffee is enough": someone of the
 * caller's own, whose words are read as the caller's.
 */
function passesOn({ words, body, before }: Run, last: number): boolean {
  if (!set('says', 'saying', 'thinks', 'feels').has(words[last] ?? '')) return false;
  const own = /^(?:my|our)$/u.test(words[body] ?? '') && PEOPLE.has(words[body + 1] ?? '');
  // "My wife is on the phone, she says": the one who was named last.
  const spoken =
    /^(?:he|she|they)$/u.test(words[body] ?? '') &&
    namesOwnLast([...before, ...words.slice(0, body)]);
  const denied = words.slice(body, last).some((word) => DENYING.has(word) || HABITS.has(word));
  return (own || spoken) && !denied;
}

/** "He put it in without asking", "without telling me": complete, and nothing said goes with it. */
const endsWithoutAsking = ({ words }: Run, last: number): boolean => {
  const ing = OBJECT_PERSONS.has(words[last] ?? '') ? last - 1 : last;
  return words[ing - 1] === 'without' && (words[ing] ?? '').endsWith('ing');
};

/** Several people with no "the" or "my" are company, and are made to do nothing: "we had guests". */
const hadAsCompany = ({ words }: Run, person: number): boolean =>
  words[person - 1] === 'had' &&
  PEOPLE.has(words[person] ?? '') &&
  /^(?:people|family|children|\w+s)$/u.test(words[person] ?? '');

const PAST_DAYS = set('yesterday', 'last', 'ago', 'earlier');

/** True when the words up to `last` take the plain verb at `at` as theirs. */
function takesVerb(run: Run, last: number, at: number): boolean {
  const { words, body } = run;
  const word = words[last] ?? '';
  const verb = words[at] ?? '';
  // "I already told you take the tea off": what was said is asked for again.
  if (word === 'said' || HAD_SAID.has(verbBefore(run, last))) {
    // "I thought you said remove the rice": what the call said is asked by nobody.
    // Nor what the shop or an offer said: only the caller's own words, and those of their own.
    if (word === 'said') {
      let who = last - 1;
      while (GAPS.has(words[who] ?? '') || HAVE.has(words[who] ?? '')) who -= 1;
      const own = /^(?:my|our)$/u.test(words[who - 1] ?? '') && PEOPLE.has(words[who] ?? '');
      if (!own && words[who] !== 'i' && words[who] !== 'we') return true;
      // "My wife had said remove the rice last week": of another day.
      const past = words[last - 1] === 'had' || words.slice(at).some((one) => PAST_DAYS.has(one));
      if (own && past) return true;
    }
    // "The lady told me take it off": said to the caller, and not by them.
    if (word === 'me' || word === 'us') return true;
    return asksOrDenies(run) || words.slice(body, last).some((one) => DENYING.has(one));
  }
  // "If not take it off", "if it does add it": the condition is said in full.
  if (words[last - 1] === 'if' && set('not', 'so', 'yes', 'no').has(word)) return false;
  const short = set('it', 'they', 'there').has(words[last - 1] ?? '') && words[last - 2] === 'if';
  if (short && (DO.has(word) || BE.has(word) || HAVE.has(word))) return false;
  // "Leave everything as it is only remove the bread."
  if (startsAt(words, last - 2, ['as', 'it', 'is'])) return false;
  if (passesOn(run, last)) return false;
  // "The tea I asked about take it off", "do not check it check the tea price".
  const ofIt = words[at + 1] === 'it' || words[at + 1] === 'them';
  if (ofIt && isTaskVerb(verb) && set('about', 'for', 'of', 'with', 'from').has(word)) return false;
  if (word === 'it' && set('check', 'confirm', 'forget').has(words[last - 1] ?? '')) return false;
  // "Under no circumstances remove the tea."
  const never = words[last - 1] === 'no' && /^(?:circumstances|account|means|case)$/u.test(word);
  if (never) return true;
  // "The other one is not take it off": no plain verb goes with "is not".
  if (word === 'not' && BE.has(words[last - 1] ?? '') && last - 1 > body) return false;
  if (neverEnds(word) || SUBJECTS.has(word) || WANTS.has(word)) return true;
  // "It did not come, please add it", "I have to go, please remove it".
  const polite = set('please', 'kindly').has(words[at - 1] ?? '');
  if (polite && (word === 'come' || word === 'go')) return false;
  if (endsWithoutAsking(run, last)) return false;
  if (GOING_ON.has(word)) return true;
  if (word === 'you') return words[last - 1] !== 'thank';
  // "I saw them take it off", "I hope you take it off", and not "it is not showing please fix it".
  const says = SAYING.has(word) && !isPast(word) && !(polite && word.startsWith('show'));
  if (SAYING.has(verbBefore(run, last)) || says) return true;
  const having = verbBefore(run, last);
  if (HAVING_DONE.has(having)) {
    // "I want them take it off" asks for it. "I had them take it off" tells of it, and "would they
    // let me take it off" asks whether they would.
    const caller = set('i', 'we').has(words[words.lastIndexOf(having, last) - 1] ?? '');
    const doer = word !== 'it' || set('let', 'make', 'help').has(having);
    return doer && !(caller && !HAD_DONE.has(having)) && !hadAsCompany(run, last);
  }
  // "My son put one more", and not "the rice, put it back".
  if (PEOPLE.has(word) && (SAME_PAST.has(verb) || word.endsWith('s') || word === 'people')) {
    return true;
  }
  return waitsForVerb(run, last);
}

/** True when the words up to `last` take a clause with a subject of its own as theirs. */
function takesClause(run: Run, last: number): boolean {
  const word = run.words[last] ?? '';
  if (word === 'in' || word === 'on') return !holdsVerb(run, run.body, last);
  if (passesOn(run, last) || endsWithoutAsking(run, last)) return false;
  if (neverEnds(word) || SUBJECTS.has(word) || WANTS.has(word) || SAYING.has(word)) return true;
  // "Check that the bread is off", "make sure that they removed it".
  if (word === 'that' && SAYING.has(run.words[last - 1] ?? '')) return true;
  // "Tell her I do not want it", and not "can you hear me I want it off".
  return TELLS_SOMEONE.has(verbBefore(run, last)) || GOING_ON.has(word);
}

/* ------------------------------------------------------------------------------------------ *
 * What may begin a clause
 * ------------------------------------------------------------------------------------------ */

/** True when a word can open the object of a verb. */
const opensObject = (run: Run, word: string): boolean =>
  POINTERS.has(word) ||
  DETERMINERS.has(word) ||
  OBJECTS.has(word) ||
  AWAY.has(word) ||
  isNumber(word) ||
  run.isItemWord(word);

/** A plain verb with its object: "take it off", "check the price", "ask them to". */
function isPlainVerb(run: Run, last: number, at: number): boolean {
  const { words } = run;
  const verb = words[at] ?? '';
  const next = words.slice(at + 1).find((word) => word !== 'please' && word !== 'kindly') ?? '';
  if (!isTaskVerb(verb)) return isUnlistedVerb(run, last, at);
  const complete = holdsVerb(run, run.body, last);
  // "I asked for the price review", "a discount review on the rice", "cancel the bread check": here
  // the word is a noun.
  const ofItem = run.isItemWord(words[at - 1] ?? '') && asksForDoing(run);
  const noun = ALSO_NOUNS.has(verb) && (FACT_NOUNS.has(words[at - 1] ?? '') || ofItem);
  if (noun && set('', 'on', 'in', 'up', 'down').has(next)) return false;
  if (next === '') {
    // "Please add", "kindly correct": the polite word makes it a request.
    const asked = set('please', 'kindly').has(words[at - 1] ?? '') && CHANGE_VERBS.has(verb);
    return complete && (asked || ALONE.has(verb)) && !takesVerb(run, last, at);
  }
  // "Please have a look."
  const looking = verb === 'have' && next === 'a' && set('look', 'check').has(words[at + 2] ?? '');
  if (looking) return complete && !takesVerb(run, last, at);
  const only = TAKES_ONLY.get(verb);
  const ofFact = verb === 'check' && FACT_NOUNS.has(next);
  const taken = only?.has(next) ?? (TAKES.get(verb)?.has(next) === true || opensObject(run, next));
  if (!taken && !ofFact) return false;
  const before = words[at - 1] ?? '';
  if (ALSO_NOUNS.has(verb) && !complete && (FACT_NOUNS.has(before) || isNumber(before))) {
    return false;
  }
  // "The coffees have the price", "my sons need two": these open a clause only after a whole one.
  const mayTell =
    set('have', 'need', 'want', 'do').has(verb) && !(verb === 'have' && next === 'it');
  if (mayTell && !complete) return false;
  return !takesVerb(run, last, at);
}

/** A verb that no list holds, by the way it is built: "the bread is stale yeet it". */
function isUnlistedVerb(run: Run, last: number, at: number): boolean {
  const { words, isItemWord } = run;
  const verb = words[at] ?? '';
  const [next, after] = [words[at + 1], words[at + 2]];
  const polite = set('please', 'kindly').has(words[at - 1] ?? '');
  if (next === 'it' || next === 'them') {
    if (after !== undefined && !AWAY.has(after) && !AFTER_IT.has(after)) return false;
  } else if (!polite || next === undefined || !(DETERMINERS.has(next) || isItemWord(next))) {
    // "Please hold the tea" shows the verb by its polite word.
    return false;
  }
  const known = isVerb(run, at) || isNoPlainVerb(verb, isItemWord);
  return !known && (polite || holdsVerb(run, run.body, last)) && !takesVerb(run, last, at);
}

/** "Do not remove it", after words that are no subject of it. */
function isDenial(run: Run, last: number, at: number): boolean {
  const { words } = run;
  if (words[at] !== 'do' || words[at + 1] !== 'not' || words[at + 2] === undefined) return false;
  if (neverEnds(words[last] ?? '') || SUBJECTS.has(words[last] ?? '')) return false;
  if (words[last] === 'you' || PEOPLE.has(words[last] ?? '')) return false;
  return holdsVerb(run, run.body, last) || isTaskVerb(words[at + 2] ?? '');
}

/** "Can you", "is it", "did they", "could the cashier". */
function isInverted(run: Run, last: number, at: number): boolean {
  const { words } = run;
  const verb = words[at] ?? '';
  const next = words[at + 1] ?? '';
  const word = words[last] ?? '';
  const modal = MODALS.has(verb);
  if (!modal && !BE.has(verb) && !DO.has(verb) && !HAVE.has(verb)) return false;
  // "Add them up, will you": the last two words only ask for it politely.
  if (words[at + 2] === undefined && (modal || verb === 'do')) return false;
  // "Can the cashier", "did my son", and after a request for a change "is the bread there".
  const changing = CHANGE_VERBS.has(words[run.body] ?? '');
  const mayAsk = modal || verb === 'did' || verb === 'does' || (BE.has(verb) && changing);
  const named = mayAsk && set('the', 'my', 'our', 'this', 'that').has(next);
  const asked = ASKED_OF.has(next) && !(HAVE.has(verb) && next === 'it' && verb !== 'has');
  if (!asked && !named) return false;
  // "The bread is there twice" and "remove the bread was the idea of my son" tell.
  if ((next === 'there' || (verb === 'was' && named)) && run.isItemWord(word)) return false;
  // "That is it", with nothing asked.
  if (next === 'it' && (word === 'that' || word === 'this')) return false;
  // "The tea I've changed my mind about can you lose it": nothing else can follow "about" there.
  const ended = modal && PREPOSITIONS.has(word) && word !== 'to';
  if ((neverEnds(word) && !ended) || WANTS.has(word) || SUBJECTS.has(word) || word === 'you') {
    return false;
  }
  return waitingQuestion(run, last) < 0;
}

/** "How much is it", "what is the total", "which one is it". */
function isQuestionWord(run: Run, last: number, at: number): boolean {
  const { words, isItemWord } = run;
  const next = words[at + 1] ?? '';
  const asks = BE.has(next) || DO.has(next) || HAVE.has(next) || MODALS.has(next);
  const opens = ((): boolean => {
    switch (words[at]) {
      case 'what':
        return true;
      case 'how':
        return asks || set('much', 'many', 'about', 'come', 'big', 'long', 'heavy').has(next);
      case 'why':
        return asks || next === 'not';
      case 'when':
      case 'where':
        return asks;
      case 'which':
        return set('one', 'of', 'item', 'items', 'thing', 'things').has(next) || isItemWord(next);
      default:
        return false;
    }
  })();
  if (!opens || takesClause(run, last)) return false;
  return !isTaskVerb(words[last] ?? '');
}

/** True when a word after a subject shows that it is one: "it is", "she said", "that does". */
function isFinite(run: Run, at: number): boolean {
  const word = run.words[at] ?? '';
  const known =
    (BE.has(word) && word !== 'be' && word !== 'been' && word !== 'being') ||
    (HAVE.has(word) && word !== 'having') ||
    DO.has(word) ||
    MODALS.has(word) ||
    set('looks', 'costs', 'needs', 'comes', 'goes', 'keeps', 'says', 'seems', 'sounds').has(word);
  return known || (isPast(word) && !run.isItemWord(word));
}

/** True when the clause from a subject on leaves its verb without an object: "I bought". */
function leavesOpen({ words, isItemWord }: Run, subject: number): boolean {
  let at = subject + 1;
  const helps = (word: string, next: string): boolean =>
    GAPS.has(word) ||
    MODALS.has(word) ||
    DO.has(word) ||
    DENYING.has(word) ||
    set('to', 'going', 'am', 'was', 'be').has(word) ||
    (HAVE.has(word) && isPast(next)) ||
    (WANTS.has(word) && next === 'to');
  while (helps(words[at] ?? '', words[at + 1] ?? '')) at += 1;
  const object = words.slice(at + 1).find((word) => !GAPS.has(word)) ?? '';
  return !(
    POINTERS.has(object) ||
    DETERMINERS.has(object) ||
    isNumber(object) ||
    isItemWord(object) ||
    set('more', 'less', 'something', 'nothing', 'everything', 'none').has(object)
  );
}

/** True when words without a verb ask by themselves: "rice out please", "bread off", "one tea please". */
function wishesAlone({ words, body, isItemWord }: Run, last: number, at: number): boolean {
  const said = words.slice(body, last + 1);
  const goes = AWAY.has(words[last] ?? '') && last > body;
  return (
    said.some(isItemWord) && (goes || words[at - 1] === 'please' || words[at - 1] === 'kindly')
  );
}

/** Someone or "it" with a verb: "they charged me twice", "it is too costly", "I want only one". */
function isStatement(run: Run, last: number, at: number): boolean {
  const { words, isItemWord } = run;
  const word = words[at] ?? '';
  const before = words[last] ?? '';
  // "The tea, I mean the rice": said in the middle of anything.
  if (word === 'i' && words[at + 1] === 'mean') return !ASKING_WORDS.has(before);
  // "(I came for rice and) tea | the bread got in by accident": a name, and another with its verb.
  const isName = (one: string): boolean => isItemWord(one) || DETERMINERS.has(one);
  const named = isItemWord(before) && words.slice(run.body, last).every(isName);
  if (named && DETERMINERS.has(word) && isItemWord(words[at + 1] ?? '')) {
    return isNounWithVerb(run, last, at);
  }
  const whole =
    holdsVerb(run, run.body, last) || exclaims(words, run.body) || wishesAlone(run, last, at);
  if (!whole || takesClause(run, last)) return false;
  if (SUBJECTS.has(word)) {
    if (before === 'that') return false;
    const said = isItemWord(before) || MEANT_BY.has(before);
    return !said || !leavesOpen(run, at) || !(asksOrDenies(run) || MEANT_BY.has(before));
  }
  const next = at + 1 + words.slice(at + 1).findIndex((one) => !GAPS.has(one));
  if (word === 'you') {
    const doer = isFinite(run, next) || isTaskVerb(words[next] ?? '');
    return doer && !isVerb(run, last) && before !== 'thank';
  }
  if (word === 'it') return isFinite(run, next) && !isTaskVerb(before);
  if (word === 'there') return BE.has(words[at + 1] ?? '') && !isVerb(run, last);
  if (word === 'that' || word === 'this' || word === 'these' || word === 'those') {
    return isFinite(run, next) && !isTaskVerb(before) && !(SAYING.has(before) || BE.has(before));
  }
  return isNounWithVerb(run, last, at);
}

/** "One coffee is enough", "the lady said", "tea not needed": a noun or a number with its verb. */
function isNounWithVerb(run: Run, last: number, at: number): boolean {
  const { words, isItemWord } = run;
  const word = words[at] ?? '';
  const before = words[last] ?? '';
  const opens =
    DETERMINERS.has(word) ||
    isNumber(word) ||
    isItemWord(word) ||
    PEOPLE.has(word) ||
    word === 'its';
  // "We are only two, one coffee is enough": the first number counts people.
  const people = /\bwe are(?: only| just| all)?$/u.test(words.slice(0, last).join(' '));
  if (!opens || isTaskVerb(before) || (isNumber(before) && !people)) return false;
  if (before === 'in' || before === 'on') return false;
  // "Instant coffee is": a name of two words opens at its first. "Two breads please one is not
  // enough" has a word between them.
  const beside = last === at - 1 && (isItemWord(before) || DETERMINERS.has(before));
  if (!DETERMINERS.has(word) && beside) return false;
  if (isNumber(word) && before === 'one') return false;
  for (let verb = at + 1; verb < Math.min(words.length, at + 7); verb += 1) {
    const one = words[verb] ?? '';
    if (one === 'not' && NEEDED.has(words[verb + 1] ?? '')) return true;
    if (isFinite(run, verb) && !(one === 'do' && words[verb + 1] !== 'not')) {
      // "The bread did the total change": the verb opens a question of its own.
      const next = words[verb + 1] ?? '';
      const helps = MODALS.has(one) || DO.has(one);
      return !ASKED_OF.has(next) && !(helps && DETERMINERS.has(next));
    }
    const ends =
      [SUBJECTS, LINKS, ASKING_WORDS, DENYING].some((list) => list.has(one)) ||
      (PEOPLE.has(one) && verb > at + 1) ||
      one === 'it';
    if (ends || (isTaskVerb(one) && !ALSO_NOUNS.has(one))) return false;
  }
  return false;
}

/** Words by which the caller corrects or takes back what was said: "no the rice", "never mind". */
function isTakingBack(run: Run, last: number, at: number): boolean {
  const { words, isItemWord } = run;
  const next = words[at + 1];
  const before = words[last] ?? '';
  switch (words[at]) {
    case 'sorry':
      return next !== undefined && !BE.has(before) && !SAYING.has(before) && !neverEnds(before);
    case 'never':
      return next === 'mind' && !neverEnds(before);
    case 'wait':
      return next !== 'for' && !neverEnds(before) && !SUBJECTS.has(before);
    case 'no':
      // "My wife says no tea."
      if (passesOn(run, last)) {
        // "My wife says no tea is left" tells of the shop.
        const tells = words.slice(at + 1, at + 5).some((word) => BE.has(word) || HAVE.has(word));
        return next === 'need' || (isItemWord(next ?? '') && !tells);
      }
      // "There is no bread" and "they said no": the word is part of what is told. "Next time no
      // bread" says when.
      if (isVerb(run, last) || neverEnds(before)) return false;
      if (/^(?:time|week|month|day)$/u.test(before)) return false;
      if (next === undefined) return holdsVerb(run, run.body, last);
      // "The rice no take it off", and not "no change to the tea".
      if (isTaskVerb(next) && opensObject(run, words[at + 2] ?? '')) return true;
      return AFTER_NO.has(next) || isItemWord(next) || isNumber(next);
    case 'not':
      return NEEDED.has(next ?? '') && !neverEnds(before) && holdsVerb(run, run.body, last);
    default:
      return false;
  }
}

/** "One coffee less please", "just one", after words that only tell something. */
function isAmount(run: Run, last: number, at: number): boolean {
  const { words } = run;
  const word = words[at] ?? '';
  const next = words[at + 1] ?? '';
  const doing = words[last] ?? '';
  const rest = words.slice(at, at + 7);
  if (asksForDoing(run) || !holdsVerb(run, run.body, last)) return false;
  // "Oh I nearly forgot one more bread please": it is asked for now.
  const recalled = doing === 'forgot' && rest.includes('please');
  if (!recalled && (takesClause(run, last) || isVerb(run, last))) return false;
  // "If it is over fifty please."
  if (set('over', 'under', 'above', 'below', 'around', 'least', 'most').has(doing)) return false;
  // "I am paying two hundred" takes the number, and "my guests are coming" does not.
  if (isNumber(doing)) return false;
  if (doing.endsWith('ing') && !TAKES_NOTHING.has(doing)) return false;
  if ((word === 'less' || word === 'minus') && (isNumber(next) || next === 'it')) return true;
  if ((word === 'just' || word === 'only') && isNumber(next)) return true;
  if (!isNumber(word) && word !== 'another') return false;
  // "I do not need this one."
  if (word === 'one' && DETERMINERS.has(words[at - 1] ?? '')) return false;
  return rest.some((one) => set('please', 'kindly', 'less', 'fewer', 'enough').has(one));
}

/** "The tea is too much for me off it goes": the word of taking away stands first. */
const isOffItGoes = ({ words }: Run, last: number, at: number): boolean =>
  AWAY.has(words[at] ?? '') &&
  /^(?:it|that|this|they|those|these)$/u.test(words[at + 1] ?? '') &&
  /^(?:go|goes|comes?)$/u.test(words[at + 2] ?? '') &&
  !neverEnds(words[last] ?? '');

/** "Not the rice the bread": the item said after one that is left out. */
function isAfterContrast(run: Run, last: number, at: number): boolean {
  const { words, body, isItemWord } = run;
  if (words[body] !== 'not' || last - body > 3 || holdsVerb(run, body + 1, last)) return false;
  const named = DETERMINERS.has(words[at] ?? '') && isItemWord(words[at + 1] ?? '');
  return named && isItemWord(words[last] ?? '');
}

/** "Coffee one tea two", "two coffees three teas": each item with a number of its own. */
function isNextInList(run: Run, last: number, at: number): boolean {
  const { words, isItemWord } = run;
  if (last !== at - 1) return false;
  const pair = [words[last - 1] ?? '', words[last] ?? ''] as const;
  const next = [words[at] ?? '', words[at + 1] ?? ''] as const;
  const numberLast = ([item, number]: readonly [string, string]): boolean =>
    isItemWord(item) && !SIZE_UNITS.has(item) && isNumber(number);
  const numberFirst = ([number, item]: readonly [string, string]): boolean =>
    numberLast([item, number]);
  if (pair[0] === next[0] || pair[1] === next[1]) return false;
  return (numberLast(pair) && numberLast(next)) || (numberFirst(pair) && numberFirst(next));
}

/** True when a new clause begins at a place. `last` is the last word before it that says something. */
function begins(run: Run, last: number, at: number): boolean {
  return (
    isPlainVerb(run, last, at) ||
    isDenial(run, last, at) ||
    isInverted(run, last, at) ||
    isQuestionWord(run, last, at) ||
    isStatement(run, last, at) ||
    isTakingBack(run, last, at) ||
    isAfterContrast(run, last, at) ||
    isOffItGoes(run, last, at) ||
    isNextInList(run, last, at) ||
    isAmount(run, last, at)
  );
}

/**
 * The places in a run of words, after the first, where a new clause begins. `before` are the words
 * that were said before the run.
 */
export function clauseStarts(
  words: Words,
  isItemWord: (word: string) => boolean,
  before: Words = [],
): readonly number[] {
  const starts: number[] = [];
  const runFrom = (from: number): Run => ({
    words,
    before,
    body: words.length - pastLeadIns(words.slice(from)).length,
    isItemWord,
  });
  let run = runFrom(0);
  for (let at = 1; at < words.length; at += 1) {
    if (at <= run.body || insideHindiVerb(words, at)) continue;
    // "Rice wapas kar do it is too heavy": the verb ends its clause.
    if (followsHindiVerb(words, at)) {
      starts.push(at);
      run = runFrom(at);
      continue;
    }
    // "Please", "just" and the like go with the verb after them.
    let opening = at;
    while (LEADING.has(words[opening] ?? '')) opening += 1;
    // "Please to remove it."
    if (words[opening] === 'to' && opening > at) opening += 1;
    if (opening >= words.length) break;
    const last = lastWord(run, at);
    if (last < 0 || !begins(run, last, opening)) continue;
    // "Four breads please we have guests": there it goes with the words before it.
    const ofBefore =
      /^(?:please|kindly)$/u.test(words[at] ?? '') && isStatement(run, last, opening);
    const from = ofBefore ? opening : at;
    starts.push(from);
    run = runFrom(from);
    at = Math.max(from, run.body);
  }
  return starts;
}
