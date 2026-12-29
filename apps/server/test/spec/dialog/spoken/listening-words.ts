/*
 * The whole sentences that only show that the caller listens (docs/FEATURES.md, F05). The list is
 * closed, and it is written out here so that a change of it fails.
 */

export const LISTENING_WORDS = [
  'okay',
  'ok',
  'sure',
  'right',
  'alright',
  'all right',
  'fine',
] as const;

const capitalised = (words: string): string => `${words.charAt(0).toUpperCase()}${words.slice(1)}`;

/** One entry as speech recognition may write it, said once: with and without marks. */
export const saidOnce = (entry: string): readonly string[] => [
  entry,
  `${capitalised(entry)}.`,
  `${entry.toUpperCase()}!`,
  `${capitalised(entry)}?`,
  `${entry},`,
];

/** The same, said twice. */
export const saidTwice = (entry: string): readonly string[] => [
  `${entry} ${entry}`,
  `${capitalised(entry)}, ${entry}.`,
  `${capitalised(entry)}. ${capitalised(entry)}.`,
  `${entry.toUpperCase()}, ${entry}?`,
];

/** Every sentence of the list, in every one of those forms. */
export const EVERY_LISTENING_SENTENCE: readonly string[] = LISTENING_WORDS.flatMap((entry) => [
  ...saidOnce(entry),
  ...saidTwice(entry),
]);
