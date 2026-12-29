import {
  NO_WORDS,
  PLEASE,
  YES_WORDS,
  isHesitation,
  phraseOf,
  phrases,
  readTranscript,
  type Heard,
} from './heard.js';
import type { ReadYesNo, YesNoQuestion } from './types.js';

/*
 * A yes or a no to a question of the call. The whole answer must be one phrase of a closed list,
 * said once or twice, or one yes word said three times. A form that names an act counts only for the
 * question it fits, because at another question the same words may mean the opposite.
 */

/** The phrases of an answer to one question. */
interface Answers {
  readonly yes: ReadonlySet<string>;
  readonly no: ReadonlySet<string>;
}

/** Yes forms that name no act: they fit every question. */
const CONSENTS = ['go ahead', 'please do'] as const;
/** One word in the two spellings that a transcript may have. */
const OKAY = ['okay', 'ok'] as const;
/** What people politely add to a yes word. None of these is a yes without one. */
const BEFORE_YES = OKAY;
const AFTER_YES = [
  ...OKAY,
  'thanks',
  'thank you',
  'correct',
  "that's right",
  'that is right',
] as const;
/** One yes word said three times. */
const THREE_TIMES: ReadonlySet<string> = new Set(
  YES_WORDS.map((word) => [word, word, word].join(' ')),
);
const NOT = ["don't", 'do not'] as const;
/** What may be said before the rest of a no: "no, don't", "no, no, stop". */
const NO_LEADS = [...NO_WORDS, 'no no', 'no no no'] as const;
/** They drop what is asked. */
const CANCELS = ['cancel', 'cancel it', 'never mind', 'nevermind'] as const;

/**
 * The lists for one question: `act` is what the question asks to do, `cancels` the words that can
 * only drop it.
 */
function answersTo(act: string | null, cancels: readonly string[]): Answers {
  const acts = act === null ? [] : [act];
  return {
    yes: new Set([
      ...YES_WORDS,
      ...phrases(['', ...YES_WORDS], [...CONSENTS, ...acts]),
      ...phrases(BEFORE_YES, YES_WORDS),
      ...phrases(YES_WORDS, AFTER_YES),
    ]),
    no: new Set([
      ...phrases(NO_LEADS, ['', 'thanks', 'thank you']),
      ...phrases(['', ...NO_LEADS], ['stop', ...cancels, ...phrases(NOT, ['', 'do it', ...acts])]),
    ]),
  };
}

/** "Cancel it" to a withdrawal may ask for the withdrawal or drop it, so it is no answer there. */
const ANSWERS: ReadonlyMap<YesNoQuestion, Answers> = new Map([
  ['draft', answersTo('send it', CANCELS)],
  ['withdrawal', answersTo('withdraw it', [])],
  ['lane', answersTo('connect me', CANCELS)],
]);
/** For a question not known here: only the forms that name no act. */
const ANSWERS_TO_ANY = answersTo(null, []);

/** True when the phrase is on the list, said once or exactly twice. */
function isOn(list: ReadonlySet<string>, phrase: string): boolean {
  if (list.has(phrase)) return true;
  const half = phrase.slice(0, (phrase.length - 1) / 2);
  return phrase === `${half} ${half}` && list.has(half);
}

/**
 * The words a yes is read from. "Please" is a filler, except in "please do": "do" alone says
 * nothing.
 */
function consentPhrase({ words }: Heard): string {
  const said = words.filter((word) => !isHesitation(word));
  return said.filter((word, at) => word !== PLEASE || said[at + 1] === 'do').join(' ');
}

/** True when more may be coming: "yes," or "yes, um". Such words are no yes yet. */
function trailsOff({ words, unfinished }: Heard): boolean {
  return unfinished || isHesitation(words.at(-1) ?? '');
}

export const yesNo: ReadYesNo = (transcript, question) => {
  const heard = readTranscript(transcript);
  if (heard === null || heard.question) return 'unclear';
  const answers = ANSWERS.get(question) ?? ANSWERS_TO_ANY;
  if (isOn(answers.no, phraseOf(heard.words))) return 'no';
  if (trailsOff(heard)) return 'unclear';
  const phrase = consentPhrase(heard);
  return isOn(answers.yes, phrase) || THREE_TIMES.has(phrase) ? 'yes' : 'unclear';
};
