import { KEY_PHRASES, REPEAT_PHRASES } from './commands.js';
import { CODE_LEADS, digitsIn } from './digits.js';
import { NO_WORDS, YES_WORDS, phraseOf, phrases, readTranscript } from './heard.js';
import { SPOKEN_CODE_LENGTH, type ReadWelcomeChoice, type WelcomeChoice } from './types.js';

/*
 * The answer to the welcome's question: a code from the cashier, or the demo? "Yes" and "no" alone
 * do not say which of the two is meant, so neither chooses.
 */

const DEMO = ['demo', 'solo demo', 'demonstration'] as const;
/** The demo asked for in more than its name, so that a "no" before it can only be about the code. */
const DEMO_SENTENCES = [
  ...phrases(['the', 'a', 'try the', 'try a', 'start the', 'just the'], DEMO),
  ...phrases(
    ['i want', "i'd like", 'i would like', 'can i', "let's", 'let me'],
    ['the', 'a', 'to try the', 'to try a', 'try the', 'try a', 'to start the', 'start the'],
    DEMO,
  ),
];
/** Having no code. In the code entry the same sentences lead back to the welcome. */
export const HAVE_NO_CODE = phrases(
  ['', ...NO_WORDS],
  ["i don't have", 'i do not have', "i haven't got"],
  ['a code', 'the code', 'any code'],
);

/** "No demo" is left out: it refuses the demo. */
const SOLO_PHRASES: ReadonlySet<string> = new Set([
  ...phrases(['', ...YES_WORDS, ...HAVE_NO_CODE], [...DEMO, 'try demo', ...DEMO_SENTENCES]),
  ...phrases(NO_WORDS, DEMO_SENTENCES),
]);

const CODE = ['a code', 'the code', 'my code'] as const;
const STAFFED = phrases(
  ['', ...YES_WORDS],
  [
    'code',
    'i have code',
    ...phrases(['', 'i have', "i've got", 'i got', 'i was given'], CODE, ['', 'from the cashier']),
    ...phrases(['the cashier', 'cashier', 'they'], ['gave me'], CODE),
  ],
);
const STAFFED_PHRASES: ReadonlySet<string> = new Set(STAFFED);

/** What announces the code itself: "I have a code, it is ...". */
const LEADS: ReadonlySet<string> = new Set([
  ...STAFFED,
  ...phrases(['', ...YES_WORDS, ...STAFFED], CODE_LEADS),
]);

const CHOICES: readonly (readonly [WelcomeChoice, ReadonlySet<string>])[] = [
  [Object.freeze({ kind: 'solo' }), SOLO_PHRASES],
  [Object.freeze({ kind: 'staffed' }), STAFFED_PHRASES],
  [Object.freeze({ kind: 'repeat' }), REPEAT_PHRASES],
  [Object.freeze({ kind: 'keys' }), KEY_PHRASES],
];
const UNCLEAR: WelcomeChoice = Object.freeze({ kind: 'unclear' });

export const welcomeChoice: ReadWelcomeChoice = (transcript) => {
  const heard = readTranscript(transcript);
  if (heard === null) return UNCLEAR;
  const phrase = phraseOf(heard.words);
  const chosen = CHOICES.find(([, list]) => list.has(phrase));
  if (chosen !== undefined) return chosen[0];
  // "Yes" before the digits answers the question about the code.
  const said = digitsIn(heard, LEADS, YES_WORDS);
  return said.kind === 'digits' && said.digits.length === SPOKEN_CODE_LENGTH
    ? { kind: 'code', digits: said.digits }
    : UNCLEAR;
};
