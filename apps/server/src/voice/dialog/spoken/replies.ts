import { callCommand } from './commands.js';
import { spokenDigits } from './digits.js';
import { NO_WORDS, phraseOf, phrases, readTranscript } from './heard.js';
import type { CodeReply, ReadCodeReply, ReadLaneReply } from './types.js';
import { HAVE_NO_CODE } from './welcome.js';
import { yesNo } from './yes-no.js';

/*
 * What the caller said at the two places of the staffed path that take speech: the code entry and
 * the store and lane question. The matchers beside this file do the reading. The commands come
 * before the digits, since "one more time" holds a number and asks for the prompt. So does the wish
 * to leave the code entry: it is read before digits and before a correction.
 */

const REPEAT: CodeReply = Object.freeze({ kind: 'repeat' });
const KEYS: CodeReply = Object.freeze({ kind: 'keys' });
const HELP: CodeReply = Object.freeze({ kind: 'help' });
const BACK: CodeReply = Object.freeze({ kind: 'back' });
const CORRECTION: CodeReply = Object.freeze({ kind: 'correction' });

/**
 * The whole sentences that lead out of the code entry, and no other. A bare "no", "back" or "sorry"
 * is none of them: between two groups of digits those take back the first group. "I have no code",
 * with the same words before it as the welcome's sentences for having none may have, is one here
 * alone: the welcome's own list does not hold it.
 */
const BACK_PHRASES: ReadonlySet<string> = new Set([
  'go back',
  'take me back',
  'let me go back',
  ...HAVE_NO_CODE,
  ...phrases(['', ...NO_WORDS], ['i have no code']),
]);

/** Neither a question nor an unfinished sentence leaves the code entry. */
function goesBack(transcript: string): boolean {
  const heard = readTranscript(transcript);
  if (heard === null || heard.question || heard.unfinished) return false;
  return BACK_PHRASES.has(phraseOf(heard.words));
}

/**
 * One of these among words without a digit takes back what was said before. A word too many here
 * only has the caller say the code again; a word too few could join two attempts at it.
 */
const CORRECTING: ReadonlySet<string> = new Set([
  ...NO_WORDS,
  ...['not', 'sorry', 'wait', 'actually', 'oops', 'mistake', 'wrong', 'incorrect', 'mean', 'meant'],
  ...['cancel', 'scratch', 'forget', 'nevermind', 'never', 'again', 'over', 'restart'],
]);
/** "That isn't right", "I didn't say that". */
const NEGATED = "n't";

function corrects(transcript: string): boolean {
  const words = readTranscript(transcript)?.words ?? [];
  return words.some((word) => CORRECTING.has(word) || word.endsWith(NEGATED));
}

export const codeReply: ReadCodeReply = (transcript) => {
  const command = callCommand(transcript);
  if (command === 'repeat') return REPEAT;
  if (command === 'keys') return KEYS;
  if (command === 'help') return HELP;
  if (goesBack(transcript)) return BACK;
  const said = spokenDigits(transcript);
  return said.kind === 'none' && corrects(transcript) ? CORRECTION : said;
};

export const laneReply: ReadLaneReply = (transcript) => {
  const answer = yesNo(transcript, 'lane');
  if (answer !== 'unclear') return answer;
  const command = callCommand(transcript);
  return command === 'repeat' || command === 'keys' || command === 'help' ? command : 'unclear';
};
