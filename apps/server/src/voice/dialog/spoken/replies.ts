import { callCommand } from './commands.js';
import { spokenDigits } from './digits.js';
import { NO_WORDS, readTranscript } from './heard.js';
import type { CodeReply, ReadCodeReply, ReadLaneReply } from './types.js';
import { yesNo } from './yes-no.js';

/*
 * What the caller said at the two places of the staffed path that take speech: the code entry and
 * the store and lane question. The matchers beside this file do the reading. The commands come
 * before the digits, since "one more time" holds a number and asks for the prompt.
 */

const REPEAT: CodeReply = Object.freeze({ kind: 'repeat' });
const KEYS: CodeReply = Object.freeze({ kind: 'keys' });
const CORRECTION: CodeReply = Object.freeze({ kind: 'correction' });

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
  if (command === 'keys' || command === 'help') return KEYS;
  const said = spokenDigits(transcript);
  return said.kind === 'none' && corrects(transcript) ? CORRECTION : said;
};

export const laneReply: ReadLaneReply = (transcript) => {
  const answer = yesNo(transcript, 'lane');
  if (answer !== 'unclear') return answer;
  const command = callCommand(transcript);
  return command === 'repeat' || command === 'keys' ? command : 'unclear';
};
