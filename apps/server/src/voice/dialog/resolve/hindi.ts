import { holds, set, type Words } from './sentence-words.js';

/*
 * Hindi verbs in an English sentence, as they are said at a till in India: "bread hata do", "rice
 * wapas kar dijiye", "tea already remove ho gaya na". The verb stands last and mostly has two words,
 * so what finds an English verb does not find it. Read here is where such a verb ends, and whether
 * it asks for something to be done, tells that it is done, or asks to be told. The items and the
 * numbers beside it are read like any others.
 */

/** The first word of a verb by which something is done to a bill: "hata do", "lagwa dijiye". */
const DOING = set(
  ...['kar', 'karwa', 'karva', 'hata', 'hatwa', 'nikal', 'nikaal', 'nikalwa', 'laga', 'lagwa'],
  ...['lagva', 'de', 'dila', 'dilwa', 'dal', 'daal', 'dalwa', 'badha', 'ghata', 'bana', 'le'],
  ...['rakh', 'dekh', 'mita'],
);
/** The first word of a verb by which something happens: "ho gaya", "lag gaya". */
const HAPPENING = set('ho', 'lag', 'hat', 'mil', 'aa', 'chala', 'kat');
/** The second word when it is to be done. */
const TO_BE_DONE = set(
  ...['do', 'dena', 'dijiye', 'dijiyega', 'dijie', 'de', 'dein', 'den', 'lo', 'lena', 'lijiye'],
  ...['lijiyega', 'denge', 'doge', 'dega', 'degi', 'sakte', 'sakti'],
);
/** The second word when it is done. */
const IS_DONE = set(
  ...[
    'diya',
    'diye',
    'di',
    'liya',
    'liye',
    'li',
    'chuka',
    'chuki',
    'chuke',
    'gaya',
    'gayi',
    'gaye',
  ],
);
/** Verbs of one word by which something is to be done: "hatao", "cancel karo". */
const ASKS = set(
  ...['karo', 'kardo', 'karna', 'kariye', 'karwao', 'karwana', 'kijiye', 'kijiyega', 'hatao'],
  ...['hatado', 'hatana', 'hataiye', 'hatwao', 'nikalo', 'nikaalo', 'nikalna', 'nikaliye', 'lagao'],
  ...['lagado', 'lagana', 'lagaiye', 'lagwao', 'lagwana', 'dalo', 'daalo', 'daliye', 'badhao'],
  ...['ghatao', 'dedo', 'dijiye', 'dekho', 'dekhiye', 'dekhna'],
);
/** Verbs of one word that tell of what is done: "remove hua", "cancel kiya". */
const TELLS = set(
  'hua',
  'hui',
  'hue',
  'kiya',
  'hataya',
  'nikala',
  'lagaya',
  'gaya',
  'gayi',
  'gaye',
);
/** Words that ask: what or whether, how much, when, why, who, where, how. */
const QUESTION = set(
  ...['kya', 'kitna', 'kitne', 'kitni', 'kab', 'kyun', 'kyon', 'kyu', 'kaun', 'kaunsa', 'kaunsi'],
  ...['kahan', 'kaise', 'kaisa', 'kaisi', 'koi'],
);
/** Verbs that ask to be told, or shown. */
const TO_BE_TOLD = /^(?:bata|bol|suna|samjha|dikha)(?:o|iye|iyega|na)?$/u;
/** "Let it be", "leave it". */
const LETS_BE = /(?:^| )(?:rehne|rahne|chhod|chod) (?:do|dijiye|dena|de)(?: |$)/u;
/** What is said after "nahi" of something the caller does not want: "tea nahi chahiye". */
const NOT_WANTED = /^(?:chahiye|mangta|len[aei]|lung[ai]|lenge)$/u;
/** Whose something is: "bread mera nahi hai". */
const MINE = set('mera', 'meri', 'mere', 'hamara', 'hamari', 'hamare', 'apna');
/** Small words that go with the verb before them. */
const AFTER_VERB = set(
  ...['hai', 'hain', 'tha', 'thi', 'na', 'ji', 'kya', 'please', 'kindly', 'yaar', 'bhai', 'bhaiya'],
  ...['abhi', 'tak', 'jaldi', 'jaaye', 'jaye', 'thanks', 'ho', 'didi', 'madam', 'sir'],
);
/** Words that deny the verb before them: "hatao mat", "hatana nahi". */
const DENYING = set('mat', 'nahi', 'nahin');
/** Someone else: "woh hata denge", "hata denge woh log". */
const OTHERS = set('woh', 'wo', 'voh', 'log');
/** Someone spoken to. */
const SPOKEN_TO = set('aap', 'tum');
/** "Theek hai", "bas": words that agree, and ask for nothing. */
const AGREEING = set('theek', 'thik', 'haan', 'accha', 'acha', 'bas', 'sahi', 'hai');

/**
 * Words that end in a verb of saying: "usne kaha", "cashier ne bola tha", "lady keh rahi hai", and
 * not "bread kaha hai", which asks where it is.
 */
const SAYING =
  /^(.*?) ?\b(?:bola|boli|bole|kaha(?! hai)|(?:keh|kah|bol) rah[aie])(?: (?:tha|thi|the|hai|hain|na))*$/u;
/** The caller, or someone of theirs: "maine bola", "meri wife ne bola", "mummy ne kaha". */
const OWN = set(
  ...['main', 'mai', 'maine', 'mene', 'hum', 'humne', 'hamne', 'wife', 'husband', 'biwi', 'pati'],
  ...['mummy', 'papa', 'maa', 'beta', 'beti', 'bete', 'dadi', 'nani', ...MINE],
);

const at = (words: Words, index: number): string => words[index] ?? '';

/** Who says something in words that end in a Hindi verb of saying; null for other words. */
function speakerIn(words: Words): Words | null {
  const said = SAYING.exec(words.join(' '));
  return said === null ? null : (said[1] ?? '').split(' ').filter(Boolean);
}

/**
 * True for "usne kaha" and "cashier ne bola": someone else says what stands beside it. Not for the
 * caller, also where nobody is named: "bola na", "unko bola tha".
 */
export function quotesOtherInHindi(words: Words): boolean {
  const speaker = speakerIn(words) ?? [];
  const told = /^(?:ko|unko|usko)$/u.test(speaker.at(-1) ?? '') && !/ne\b/u.test(speaker.join(' '));
  return speaker.length > 0 && !told && !holds(speaker, OWN);
}

/** How many words the Hindi verb at a place has, or 0. */
function verbAt(words: Words, index: number): number {
  const [word, next] = [at(words, index), at(words, index + 1)];
  if (DOING.has(word) && (TO_BE_DONE.has(next) || IS_DONE.has(next))) return 2;
  if (HAPPENING.has(word) && IS_DONE.has(next)) return 2;
  return ASKS.has(word) || TELLS.has(word) ? 1 : 0;
}

/** True when a place stands inside a Hindi verb: the "do" of "hata do" opens no clause. */
export const insideHindiVerb = (words: Words, index: number): boolean =>
  verbAt(words, index - 1) === 2;

/**
 * True when a Hindi verb and its clause end right before a place: "rice wapas kar do | it is too
 * heavy", "usne kaha | tea hata do". Words that only deny the verb or say who does it go with it:
 * "hatao mat", "hata denge woh log".
 */
export function followsHindiVerb(words: Words, index: number): boolean {
  if (AFTER_VERB.has(at(words, index)) || DENYING.has(at(words, index))) return false;
  if (speakerIn(words.slice(0, index)) !== null) return true;
  if (verbAt(words, index - 2) !== 2 && verbAt(words, index - 1) !== 1) return false;
  const closes = (word: string): boolean =>
    [AFTER_VERB, DENYING, OTHERS, SPOKEN_TO].some((all) => all.has(word));
  return !words.slice(index).every(closes);
}

/** True for "kya aap bread hata sakte ho" and "hata denge": a request that is put as a question. */
export const asksPolitelyInHindi = (words: Words): boolean =>
  words.some(
    (word, index) => /^(?:sakt[ei]|denge|doge)$/u.test(word) && verbAt(words, index - 1) > 0,
  );

/** What the words of a part do by a Hindi verb or question word in them. */
export type HindiReading = 'request' | 'unwanted' | 'question' | 'told' | 'negation' | 'aside';

/** Reads a part by its Hindi verb; null when it holds none. `asked` is set by a question mark. */
export function readHindi(
  words: Words,
  asked: boolean,
  isItemWord: (word: string) => boolean,
): HindiReading | null {
  const tells = asked ? 'question' : 'told';
  if (speakerIn(words) !== null) return tells;
  // "(Bread hata do) agar fresh nahi hai": it only says what that hangs on.
  const does = words.some((_word, index) => verbAt(words, index) > 0);
  if (/^(?:agar|yadi)$/u.test(at(words, 0)) && !does) return tells;
  const no = words.findIndex((word) => DENYING.has(word) && !isItemWord(word));
  if (no >= 0 && NOT_WANTED.test(at(words, no + 1)) && at(words, no) !== 'mat') {
    // "Hatana nahi chahiye": it should not go. "Hata do, nahi chahiye": it should.
    return verbAt(words, no - 1) === 1 && at(words, no - 1).endsWith('na')
      ? 'negation'
      : 'unwanted';
  }
  if (no >= 0 && (no > 0 || at(words, no) === 'mat')) {
    if (MINE.has(at(words, no - 1))) return 'unwanted';
    // "Do nahi, ek chahiye", "mat lena, hata do": what follows the denied word asks by itself.
    const after = words.slice(no + 2);
    // "Hatao mat, mujhe chahiye": the caller needs it, and it stays.
    const denies = verbAt(words, no - 1) === 1 || verbAt(words, no - 2) === 2;
    const stays = denies && !after.some((_word, index) => verbAt(after, index) > 0);
    const asks = !stays && readHindi(after, asked, isItemWord) === 'request';
    return asks ? 'request' : 'negation';
  }
  const text = words.join(' ');
  if (LETS_BE.test(text)) return 'negation';
  const verbs = words.flatMap((_word, index) => {
    const length = insideHindiVerb(words, index) ? 0 : verbAt(words, index);
    return length === 0 ? [] : [words.slice(index, index + length)];
  });
  const last = verbs.at(-1) ?? [];
  // "Woh tea hata denge", "cashier hata dega" tell what others will do, and "aap tea hata denge"
  // asks for it.
  const theirs = words.includes('denge') && holds(words, OTHERS) && !holds(words, SPOKEN_TO);
  if ((theirs || /^deg[ai]$/u.test(last.at(-1) ?? '')) && !words.includes('kya')) return tells;
  if (asksPolitelyInHindi(words)) return 'request';
  if (holds(words, QUESTION) || words.some((word) => TO_BE_TOLD.test(word))) return 'question';
  const done = (last.length === 1 ? TELLS : IS_DONE).has(last.at(-1) ?? '');
  // "Hata diya jaye" asks for it to be done.
  if (last.length > 0 && done) return /\bja{1,2}ye\b/u.test(text) ? 'request' : tells;
  if (last.length > 0) {
    // "Kar do" alone says "do it", and "hata do" what is to be done.
    const says =
      words.length > last.length || !/^(?:kar|karo|kardo|de|dedo|le)$/u.test(at(last, 0));
    // "Bread rakh do" keeps it, and "wapas rakh do" puts it back.
    const keeps = last[0] === 'rakh' && !holds(words, set('wapas', 'side', 'alag'));
    if (keeps) return 'negation';
    return says ? 'request' : 'aside';
  }
  if (words.includes('chahiye')) return 'request';
  if (!holds(words, set('hai', 'hain'))) return null;
  return words.every((word) => AGREEING.has(word)) ? 'aside' : tells;
}
