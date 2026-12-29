import { readTranscript } from './heard.js';

/*
 * Words that people say to show that they listen. None of them is a yes (`YES_WORDS`), so none ever
 * sends anything. Where a question waits for a yes or a no, the call asks for one of the two.
 */

const LISTENING = ['okay', 'ok', 'sure', 'right', 'alright', 'all right', 'fine'] as const;

/** Each said once or twice. */
const LISTENING_PHRASES: ReadonlySet<string> = new Set(
  LISTENING.flatMap((phrase) => [phrase, `${phrase} ${phrase}`]),
);

/**
 * True when the whole sentence only shows that the caller listens: one phrase of the list, said once
 * or twice, in any case and with any marks. Any other word makes it false, a filler included ("um,
 * okay"), and so do two different phrases ("okay, sure") and a transcript that cannot be read.
 */
export function showsListening(transcript: string): boolean {
  const heard = readTranscript(transcript);
  return heard !== null && LISTENING_PHRASES.has(heard.words.join(' '));
}
