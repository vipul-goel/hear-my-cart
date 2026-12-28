/*
 * Compares the texts the platform reports as played with the texts that were sent. The platform
 * reports a line in pieces, so both sides are put together, in order, and compared as they are but
 * for white space: every run of it counts as one space. Nothing else is forgiven.
 *
 * Only words of this file come out of a comparison, never a text or a part of one.
 */

export const PLAYED_TEXTS = [
  'played',
  'sameWords',
  'textShorter',
  'textLonger',
  'textSpacing',
  'textDiffers',
] as const;
/**
 * What the texts reported as played show about the lines sent.
 * - `played`: every line was played to its end, and nothing else explains the texts;
 * - `sameWords`: so it seems, but an earlier line with the same words may have been played instead;
 * - `textShorter`, `textLonger`: a part of the lines was played, or all of them and more;
 * - `textSpacing`: the same characters, with white space in other places;
 * - `textDiffers`: other words.
 * Only `played` says that a line has finished. The others say why it cannot be told.
 */
export type PlayedTexts = (typeof PLAYED_TEXTS)[number];

/** Texts one after another, with every run of white space as one space. */
export function putTogether(texts: readonly string[]): string {
  return texts.join(' ').replace(/\s+/gu, ' ').trim();
}

/**
 * Every beginning of `heard` that lines sent earlier can account for: any of them, in their order.
 * The empty beginning, that none of them was played, is always one.
 */
function beginningsOf(heard: string, earlier: readonly string[]): ReadonlySet<string> {
  const beginnings = new Set(['']);
  for (const line of earlier) {
    for (const beginning of [...beginnings]) {
      const longer = putTogether([beginning, line]);
      if (heard.startsWith(longer)) beginnings.add(longer);
    }
  }
  return beginnings;
}

/** Why the texts do not show that the lines were played to their end. */
function mismatchOf(heard: string, whole: string): PlayedTexts {
  if (whole.startsWith(heard)) return 'textShorter';
  if (heard.startsWith(whole)) return 'textLonger';
  const packed = (text: string): string => text.replaceAll(' ', '');
  return packed(heard) === packed(whole) ? 'textSpacing' : 'textDiffers';
}

/**
 * Whether `played`, the texts the platform reported in one go, shows that every line of `sent` was
 * played to its end. `earlier` holds lines sent before them that may still have been to come: some
 * of those may have been played first. When the texts can also be explained with a part of `sent`
 * still to come, it cannot be told.
 */
export function comparePlayed(
  played: readonly string[],
  sent: readonly string[],
  earlier: readonly string[],
): PlayedTexts {
  const heard = putTogether(played);
  if (heard === '') return 'textShorter';
  let whole = false;
  let part = false;
  for (const beginning of beginningsOf(heard, earlier)) {
    for (let count = 0; count <= sent.length; count += 1) {
      if (putTogether([beginning, ...sent.slice(0, count)]) !== heard) continue;
      if (count === sent.length) whole = true;
      else part = true;
    }
  }
  if (whole) return part ? 'sameWords' : 'played';
  return part ? 'textShorter' : mismatchOf(heard, putTogether(sent));
}
