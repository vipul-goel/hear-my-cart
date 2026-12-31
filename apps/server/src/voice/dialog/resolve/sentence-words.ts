import { numberAt, type Token } from './words.js';

/*
 * The words that tell how a sentence is built, shared by the cutting of a run of words into clauses
 * (clauses.ts) and by the reading of what each one does (sentence.ts). None of these lists is a
 * condition for a change: a word that stands in none of them is read by its place in the sentence.
 */

export type Words = readonly string[];

export const set = (...words: readonly string[]): ReadonlySet<string> => new Set(words);
export const phrases = (...all: readonly string[]): readonly Words[] =>
  all.map((phrase) => phrase.split(' '));

/* ------------------------------------------------------------------------------------------ *
 * Small and polite words
 * ------------------------------------------------------------------------------------------ */

/** Small words at the start of a part, which say nothing of what follows. */
const FILLERS = set(
  ...['um', 'umm', 'uh', 'uhh', 'er', 'erm', 'hmm', 'mm', 'ah', 'oh', 'so', 'okay', 'well', 'hey'],
  ...['hi', 'hello', 'and', 'but', 'also', 'sorry', 'right', 'now', 'please', 'kindly', 'yes'],
  ...['yeah', 'yep', 'no', 'nope', 'actually', 'basically', 'honestly', 'look', 'listen', 'wait'],
  ...['anyway', 'then', 'plus', 'just', 'maybe', 'perhaps', 'probably', 'possibly', 'like', 'sir'],
  ...['madam', 'miss', 'thanks', 'great', 'fine', 'sure', 'simply', 'first', 'firstly', 'instead'],
  ...['alternatively', 'finally', 'lastly', 'next', 'secondly', 'really', 'hopefully', 'obviously'],
  ...['maam', "ma'am", 'mam', 'bhaiya', 'bhai', 'didi', 'ji', 'beta', 'brother', 'sister', 'dear'],
  ...['namaste', 'namaskar', 'arre', 'arey', 'accha', 'acha', 'haan', 'yaar', 'na', 'see'],
  ...[
    'nahi',
    'nahin',
    'suno',
    'suniye',
    'theek',
    'thik',
    'bas',
    'uncle',
    'aunty',
    'auntie',
    'boss',
  ],
  ...['anna', 'akka', 'bhabhi', 'dada', 'better', 'mate', 'darling', 'buddy', 'pal', 'folks'],
);
/**
 * The same words where they are the verb ("look up whether it was added" asks to be told), or say
 * when: "next time no bread" asks for nothing now.
 */
const NO_FILLERS = set(
  ...['like to', 'look up', 'look at', 'look into', 'look over', 'look for', 'look through'],
  ...['see if', 'see whether', 'see to', 'see that', 'see what', 'see how', 'see the', 'see my'],
  ...['wait for', 'see why', 'see which', 'next time', 'next week', 'next month'],
);
const LEAD_INS = phrases(
  ...['excuse me', 'hold on', 'hang on', 'one second', 'one sec', 'one moment'],
  ...['one minute', 'just a second', 'just a moment', 'just a minute', 'a second', 'a moment'],
  ...['by the way', 'you know what', 'you know', 'i mean', 'i said', 'like i said', 'as i said'],
  ...['the thing is', 'it is just that', 'one thing', 'one more thing', 'one last thing'],
  ...['another thing', 'last thing', 'in that case', 'come to think of it'],
  ...['now that i think about it', 'now that i think of it', 'that i think about it'],
  ...['first of all', 'i told you to', 'what i want is', 'what i need is', 'what we want is'],
  ...['what we need is', 'what i will do is', 'what i would like is', 'what we will do is'],
  ...['all right', 'let me think', 'let me see', 'good morning', 'good evening', 'good afternoon'],
  ...['go ahead and', 'you see', 'for now', 'of course', 'no wait', 'at least', 'at this point'],
  ...['to be honest', 'thank you', 'the problem is', 'the issue is', 'my problem is', 'good day'],
  // Said to someone in the form of a request, and asking for nothing.
  ...['trust me', 'believe me', 'believe you me', 'bear with me', 'bear with us', 'mind you'],
  ...[
    'correct me if i am wrong',
    'take my word for it',
    'mark my words',
    'forgive me',
    'pardon me',
  ],
  ...['do not get me wrong', 'let me tell you', 'tell you what', 'i tell you what', 'guess what'],
  ...['take your time', 'relax', 'calm down', 'rest assured', 'change of plan', 'change of plans'],
  ...['change of mind', 'change of heart', 'my bad', 'my mistake', 'my fault', 'my apologies'],
  ...[
    'after all',
    'all in all',
    'in the end',
    'in fact',
    'in any case',
    'either way',
    'if you ask me',
  ],
  ...['to tell you the truth', 'as a matter of fact', 'at the end of the day'],
  // Said before the verb of a request, and part of its politeness.
  ...['feel free to', 'be so kind as to', 'be so good as to', 'be kind enough to'],
  ...['sorry love', 'please love', 'okay love', 'right love', 'hello love', 'hi love', 'no love'],
  ...['yes love', 'thanks love', 'thank you love', 'excuse me love', 'my love', 'my dear'],
);
/** Words that say the caller is not sure. What follows them decides what the part does. */
const HEDGES = phrases(
  ...['i think that', 'i think', 'i guess', 'i suppose', 'i believe', 'i reckon', 'i would say'],
  ...['i feel like', 'i feel', 'i forgot to say', 'i forgot to tell you', 'i wanted to say'],
  ...['i want to say', 'i want to tell you', 'i am saying', 'i already said', 'i am telling you'],
  ...['i am afraid that', 'i am afraid', 'i am sorry', 'i am sure that', 'i am sure'],
  ...['i keep saying', 'i keep telling you', 'i have said', 'i have told you', 'i did say'],
  ...['i did tell you'],
);

/** Words between a subject and its verb that change nothing. */
export const GAPS = set(
  ...['now', 'just', 'still', 'already', 'also', 'really', 'currently', 'only', 'actually', 'even'],
  ...['probably', 'please', 'kindly', 'possibly', 'maybe', 'perhaps', 'quickly', 'both', 'all'],
  ...['definitely', 'simply', 'then', 'honestly', 'kind', 'sort', 'somehow', 'ever', 'normally'],
  ...['first'],
);

/* ------------------------------------------------------------------------------------------ *
 * Who does something
 * ------------------------------------------------------------------------------------------ */

/** Someone a request can be put to or made by, as a subject. */
export const PERSONS = phrases(
  ...['you guys', 'you people', 'you', 'they', 'we', 'i', 'he', 'she', 'someone', 'somebody'],
  ...['anyone', 'anybody', 'the cashier', 'the lady', 'the man', 'the guy', 'the girl', 'the boy'],
  ...['the person', 'the staff', 'the gentleman', 'the woman', 'the manager', 'cashier'],
  ...['one of you', 'your colleague', 'that lady', 'that man', 'this lady', 'this man'],
);
/** The same as an object: "ask them to", "get the cashier to". */
export const PERSON_OBJECTS = phrases(
  ...['you guys', 'you people', 'you', 'them', 'him', 'her', 'someone', 'somebody', 'anyone'],
  ...['the cashier', 'the lady', 'the man', 'the guy', 'the girl', 'the boy', 'the person'],
  ...['the staff', 'the gentleman', 'the woman', 'the manager', 'cashier', 'your colleague'],
  ...['that lady', 'that man', 'this lady', 'this man'],
);

/* ------------------------------------------------------------------------------------------ *
 * Verbs, and what goes with them
 * ------------------------------------------------------------------------------------------ */

export const MODALS = set(
  ...['can', 'could', 'would', 'will', 'may', 'might', 'shall', 'should', 'must'],
);
export const WANTS = set(
  ...['want', 'need', 'require', 'fancy', 'like', 'love', 'prefer', 'wish', 'wants'],
);

/** Words of taking away that stand after their verb: "take it off", "put it back". */
export const AWAY = set('off', 'out', 'away', 'back', 'gone', 'behind', 'aside');

export const POINTERS = set('it', 'that', 'this', 'them', 'those', 'these');
export const DETERMINERS = set(
  ...['the', 'my', 'our', 'your', 'that', 'this', 'those', 'these', 'a', 'an', 'some', 'all'],
  ...['another', 'any', 'every', 'each', 'both', 'half', 'most', 'no', 'their'],
);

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
  ...['hundred', 'aniseed', 'linseed', 'flaxseed'],
);
/** Verbs whose past form is the same word: "you set it to one" tells, "set it to one" asks. */
export const SAME_PAST = set('set', 'put', 'cut', 'let', 'hit', 'shut', 'read', 'cost');

export const isPast = (word: string): boolean =>
  IRREGULAR_PAST.has(word) || (/^[a-z]{2,}ed$/u.test(word) && !NOT_PAST.has(word));

/** Words that show where the verb of an item or a number stands. */
export const FINITE = set(
  ...['is', 'are', 'was', 'were', 'has', 'have', 'had', 'does', 'do', 'did', 'should', 'must'],
  ...['ought', 'can', 'could', 'will', 'would', 'may', 'might', 'need', 'needs', 'goes', 'comes'],
  ...['go', 'says', 'shows', 'looks', 'seems', 'costs', 'keeps', 'cost', 'belongs', 'belong'],
  ...['smells', 'tastes', 'sounds', 'feels', 'contains'],
);

/** What a caller can be told of the bill. Alone, or asked for, they are a question. */
export const FACT_NOUNS = set(
  ...['total', 'price', 'prices', 'cost', 'costs', 'amount', 'status', 'list', 'size', 'sizes'],
  ...['weight', 'details', 'quantity', 'quantities', 'sum', 'receipt', 'subtotal', 'discount'],
  ...['discounts', 'offer', 'offers', 'deal', 'deals', 'savings', 'information', 'info', 'balance'],
  ...['rate', 'rates', 'scheme', 'schemes'],
);

/** Openings that only suppose something. */
export const SUPPOSING = phrases(
  ...['suppose', 'supposing', 'imagine', 'say i', 'say we', 'say they', 'let us say', 'assuming'],
  ...['assume', 'what if', 'if', 'unless', 'in case', 'whether', 'provided', 'once', 'when'],
  ...['whenever', 'until', 'till', 'as soon as', 'even if', 'even when', 'only if', 'only when'],
);

/* ------------------------------------------------------------------------------------------ *
 * Reading helpers
 * ------------------------------------------------------------------------------------------ */

export const startsAt = (words: Words, at: number, phrase: Words): boolean =>
  phrase.every((word, index) => words[at + index] === word);

/** How many words the longest of the phrases takes at a place, or 0. */
export function phraseAt(words: Words, at: number, all: readonly Words[]): number {
  let longest = 0;
  for (const phrase of all) {
    if (phrase.length > longest && startsAt(words, at, phrase)) longest = phrase.length;
  }
  return longest;
}
export const opensWith = (words: Words, all: readonly Words[]): number => phraseAt(words, 0, all);
export const holds = (words: Words, all: ReadonlySet<string>): boolean =>
  words.some((word) => all.has(word));

/** The words from the first that is no small word between a subject and its verb. */
export function pastGaps(words: Words): Words {
  let at = 0;
  while (GAPS.has(words[at] ?? '')) at += 1;
  return words.slice(at);
}

/** The words from the first that says something: past small words, lead-ins and "I think". */
export function pastLeadIns(given: Words): Words {
  let words = given;
  for (;;) {
    const lead = opensWith(words, LEAD_INS);
    const hedge = opensWith(words, HEDGES);
    if (lead > 0) words = words.slice(lead);
    else if (hedge > 0 && words.length > hedge) words = words.slice(hedge);
    else if (FILLERS.has(words[0] ?? '') && !NO_FILLERS.has(words.slice(0, 2).join(' '))) {
      words = words.slice(1);
    } else return words;
  }
}

/** True for "I think" and the like with nothing after it. */
export const onlyHedges = (words: Words): boolean =>
  words.length > 0 && opensWith(words, HEDGES) === words.length;

/** True for a word that says no more than a small one at the start of a sentence. */
export const isFiller = (word: string): boolean => FILLERS.has(word);

export const tokenOf = (word: string): Token => ({
  kind: /^\p{Nd}+$/u.test(word) ? 'digits' : 'word',
  text: word,
});
export const isNumber = (word: string | undefined): boolean =>
  word !== undefined && numberAt([tokenOf(word)], 0) !== undefined;
