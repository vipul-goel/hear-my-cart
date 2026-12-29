import type { LineCapture } from '@hear-my-cart/server/logging';

/*
 * What a server's log may not hold of a typed call: a sentence somebody typed (docs/FEATURES.md,
 * section 8). The mock provider reads a sentence in lower case, so the log is searched for its words
 * in their order, in any case and with any marks. They are looked for as whole words, since a short
 * one such as "yes" could stand inside a random identifier by chance.
 */

/** The words of a text in lower case, with one space on each side of every word. */
const wordsOf = (text: string): string =>
  ` ${
    text
      .toLowerCase()
      .match(/[a-z0-9]+/gu)
      ?.join(' ') ?? ''
  } `;

/** What the call made of an answer to its question: one of these words, whatever was typed. */
const FIXED_ANSWERS: readonly unknown[] = ['yes', 'no', 'unclear'];

/**
 * A line of the log without the one field that holds such a word by design: `answer` of a
 * `spokenAnswer` line, and only while it holds nothing but that word. Every other field of that line,
 * and every other line, is searched whole.
 */
function withoutFixedAnswer(line: string): string {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return line;
  }
  if (typeof record !== 'object' || record === null || !('answer' in record)) return line;
  const { answer, ...rest } = record;
  const fixed = 'event' in rest && rest.event === 'spokenAnswer' && FIXED_ANSWERS.includes(answer);
  return fixed ? JSON.stringify(rest) : line;
}

/** The typed sentences that a line of the log holds. */
export function sentencesInLog(
  { lines }: Pick<LineCapture, 'lines'>,
  sentences: readonly string[],
): string[] {
  const log = lines.map((line) => wordsOf(withoutFixedAnswer(line)));
  return sentences.filter((sentence) => log.some((line) => line.includes(wordsOf(sentence))));
}
