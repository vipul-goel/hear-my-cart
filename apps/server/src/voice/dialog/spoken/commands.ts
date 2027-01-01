import { NO_WORDS, YES_WORDS, phraseOf, phrases, readTranscript } from './heard.js';
import {
  READ_ITEMS_PHRASES,
  READ_NOTHING_PHRASES,
  READ_TOTALS_PHRASES,
  WHAT_IS_LEFT_PHRASES,
  type Phrases,
} from './readings.js';
import type { CallCommand, ReadCallCommand } from './types.js';

/*
 * Short whole sentences that steer the call itself. A sentence that says anything more, such as
 * "are you finished scanning the rice", is no command.
 */

export const REPEAT_PHRASES: ReadonlySet<string> = new Set(
  phrases(
    ['', 'sorry'],
    [
      'repeat',
      'again',
      'say again',
      'come again',
      'once more',
      'one more time',
      'pardon',
      'what did you say',
      'what was that',
      ...phrases(
        ['', 'can you', 'could you'],
        ['repeat that', 'repeat it', 'say that again', 'say it again'],
      ),
    ],
  ),
);

export const KEY_PHRASES: ReadonlySet<string> = new Set([
  ...phrases(
    ['', 'the', 'which', 'what', 'what are the', 'tell me the', 'list the'],
    ['keys', 'buttons'],
  ),
  ...phrases(
    ['which', 'what'],
    ['keys', 'buttons'],
    ['are there', 'can i press', 'can i use', 'do i press'],
  ),
  'what can i press',
]);

const HELP_PHRASES: ReadonlySet<string> = new Set([
  'help',
  'help me',
  'i need help',
  'can you help me',
  'what can i say',
  'what can i ask',
  'what can i do',
  'what do i say',
]);

/**
 * How the caller's request stands. Only the request as such is asked about: "the status of the rice"
 * is a question about the bill. The reader writes "its" as "it's", so the list does too.
 */
const STATUS_PHRASES: ReadonlySet<string> = new Set([
  'status',
  ...phrases(['', 'what is', "what's"], ['the status', "it's status", 'the status of my request']),
  'my request status',
  'tell me the status',
  'how is my request',
]);

/** Being done with the call's questions. None of them speaks of paying. */
const FINISHED_PHRASES: ReadonlySet<string> = new Set(
  phrases(
    [
      'finished',
      'done',
      'all done',
      ...phrases(
        ['', ...NO_WORDS, ...YES_WORDS],
        [
          ...phrases(["i'm", 'i am', "we're", 'we are'], ['finished', 'done', 'all done']),
          "that's all",
          'that is all',
          "that's everything",
          'nothing else',
        ],
      ),
    ],
    ['', 'thanks', 'thank you'],
  ),
);

const STOP_LISTENING_PHRASES: ReadonlySet<string> = new Set([
  'stop listening',
  'stop listening now',
  'stop listening to me',
  'pause listening',
]);

const CANCEL_PHRASES: ReadonlySet<string> = new Set([
  'cancel',
  'cancel it',
  'cancel that',
  'cancel this',
  'never mind',
  'nevermind',
  'forget it',
  'forget that',
]);

/** Commands that only tell the caller something: asked as a question they mean the same. */
const TELLING: readonly (readonly [CallCommand, Phrases])[] = [
  ['repeat', REPEAT_PHRASES],
  ['help', HELP_PHRASES],
  ['keys', KEY_PHRASES],
  ['status', STATUS_PHRASES],
  ['whatIsLeft', WHAT_IS_LEFT_PHRASES],
];
/** Commands that change the call: neither a question nor an unfinished sentence is one. */
const CHANGING: readonly (readonly [CallCommand, Phrases])[] = [
  ['finished', FINISHED_PHRASES],
  ['stopListening', STOP_LISTENING_PHRASES],
  ['cancel', CANCEL_PHRASES],
];
/**
 * How much is read aloud. They change the call too, but for a wish with a question mark, as
 * "can you stop reading?" is written down: that is one. "Stop reading?" is not.
 */
const READING: readonly (readonly [CallCommand, Phrases])[] = [
  ['readItems', READ_ITEMS_PHRASES],
  ['readTotals', READ_TOTALS_PHRASES],
  ['readNothing', READ_NOTHING_PHRASES],
];
const WISH = /^(?:can|could|will|would) you /u;

/** Praise, though "well" is a filler elsewhere. */
const PRAISE = 'well done';

export const callCommand: ReadCallCommand = (transcript) => {
  const heard = readTranscript(transcript);
  if (heard === null || heard.words.join(' ').includes(PRAISE)) return null;
  const phrase = phraseOf(heard.words);
  const { question, unfinished } = heard;
  const lists = [
    ...TELLING,
    ...(question || unfinished ? [] : CHANGING),
    ...(unfinished || (question && !WISH.test(phrase)) ? [] : READING),
  ];
  return lists.find(([, list]) => list.has(phrase))?.[0] ?? null;
};
