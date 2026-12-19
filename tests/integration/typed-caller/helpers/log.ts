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

/** The typed sentences that a line of the log holds. */
export function sentencesInLog(
  { lines }: Pick<LineCapture, 'lines'>,
  sentences: readonly string[],
): string[] {
  const log = lines.map(wordsOf);
  return sentences.filter((sentence) => log.some((line) => line.includes(wordsOf(sentence))));
}
