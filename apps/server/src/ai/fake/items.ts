import type { IntentRef } from '@hear-my-cart/contracts';

import { isStoreRef } from '../context/index.js';
import type { IntentCandidate, IntentContext } from '../types.js';

/*
 * What the keyword rules read of a sentence: which items it names, by the words of their labels,
 * and its other words in a plain form with each item written as "#". The rules look for their
 * keywords in that form, so no item's name stands in a rule and no label can be taken for a keyword.
 */

const COUNT_WORDS: ReadonlyMap<string, number> = new Map([
  ['zero', 0],
  ['one', 1],
  ['two', 2],
  ['three', 3],
  ['four', 4],
  ['five', 5],
  ['six', 6],
  ['seven', 7],
  ['eight', 8],
  ['nine', 9],
  ['ten', 10],
  ['eleven', 11],
  ['twelve', 12],
  ['thirteen', 13],
  ['fourteen', 14],
  ['fifteen', 15],
  ['sixteen', 16],
  ['seventeen', 17],
  ['eighteen', 18],
  ['nineteen', 19],
  ['twenty', 20],
  ['couple', 2],
]);

/** A count in the plain form, for the patterns of the rules. */
export const COUNT = `(?:\\d{1,3}|${[...COUNT_WORDS.keys()].join('|')})`;

/** A count said as digits, or as a word up to twenty. */
export function countOf(token: string | undefined): number | undefined {
  if (token === undefined) return undefined;
  return /^\d{1,3}$/.test(token) ? Number(token) : COUNT_WORDS.get(token);
}

/** Label words that say nothing about which item is meant. */
const IGNORED_LABEL_WORDS: ReadonlySet<string> = new Set(['the', 'and', 'with', 'for', 'pack']);

/** The words of an item's label that can name it. */
function labelWords({ label }: IntentCandidate): string[] {
  return (label.toLowerCase().match(/[a-z]+|\d+/g) ?? []).filter(
    (word) => word.length >= 3 && !IGNORED_LABEL_WORDS.has(word),
  );
}

/**
 * Whether a word said is a label word, as it is or with an "s" added: "coffees" for "coffee", but
 * not "loaves" for "loaf".
 */
const saysLabelWord = (word: string, labelWord: string): boolean =>
  word === labelWord || word === `${labelWord}s`;

interface Match {
  readonly score: number;
  readonly refs: readonly IntentRef[];
}

/** The items that share the most label words with the words said, and how many they share. */
function matching(said: readonly string[], items: readonly IntentCandidate[]): Match {
  let best: Match = { score: 0, refs: [] };
  for (const item of items) {
    const score = new Set(
      labelWords(item).filter((label) => said.some((word) => saysLabelWord(word, label))),
    ).size;
    if (score > best.score) best = { score, refs: [item.ref] };
    else if (score === best.score && score > 0) best = { score, refs: [...best.refs, item.ref] };
  }
  return best;
}

/** What the words fit: an item on the bill, and one of the store only when it fits them better. */
function fitting(said: readonly string[], context: IntentContext): readonly IntentRef[] {
  const onBill = matching(said, context.candidates);
  const inStore = matching(said, context.storeItems ?? []);
  return inStore.score > onBill.score ? inStore.refs : onBill.refs;
}

/** One place in a sentence that names an item. */
export interface Mention {
  /** Every item the words fit: one when it is clear which is meant. */
  readonly fits: readonly IntentRef[];
  /** Which "#" of the plain form it is, from 0. */
  readonly at: number;
}

/** A sentence, or a part of one, as the rules read it. */
export interface Piece {
  /** As it was said, in lower case. */
  readonly text: string;
  /** Its words in the plain form, each item as "#". */
  readonly plain: string;
  /** The items it names, in order. */
  readonly mentions: readonly Mention[];
}

/** What an item comes in, for the patterns of the rules. */
export const UNITS =
  '(?:packets?|packs?|bags?|box|boxes|loaf|loaves|bottles?|tins?|jars?|cartons?|pieces?|units?)';
/** What the size of an item is told in, for the patterns of the rules. */
export const MEASURES = '(?:kg|g|ml|l|kilos?|kilograms?|grams?|lit(?:re|er)s?)';

/** The steps to the plain form, in order. */
const PLAIN_STEPS: readonly (readonly [RegExp, string])[] = [
  [/[^a-z0-9#'\s]+/g, ' '],
  [/#'s?(?![a-z])/g, '#'],
  [/\b(?:the same|this|that) one\b/g, 'it'],
  // "A coffee" is a count of one where something is added or taken away.
  [
    new RegExp(
      `\\b(add|added|take|taken|took|remove|removed|drop|knock|cut|without) an? (?=(?:${UNITS} of (?:the |my )?)?#)`,
      'g',
    ),
    '$1 one ',
  ],
  [/\ban? (?=extra |additional )/g, 'one '],
  [/\b(?:the|my|our|an?|please|kindly|thanks|thank you)\b/g, ' '],
  // The size said with an item is part of its name.
  [new RegExp(`\\b\\d+ ?${MEASURES}\\b`, 'g'), ' '],
  [/\s+/g, ' '],
  [new RegExp(`# ${MEASURES}(?![a-z])`, 'g'), '#'],
  [new RegExp(`\\b${UNITS} of (?=#)`, 'g'), ''],
  [new RegExp(`# ${UNITS}(?![a-z])`, 'g'), '#'],
  [new RegExp(`\\b(${COUNT}) of (?:${COUNT} )?(?=#|it\\b|them\\b|those\\b|these\\b)`, 'g'), '$1 '],
  [/^ | $/g, ''],
];

/** Reads a sentence, or a part of one, against the items of a request. */
export function read(said: string, context: IntentContext): Piece {
  const text = said.toLowerCase().replace(/\u2019/g, "'");
  const labels = [...context.candidates, ...(context.storeItems ?? [])].flatMap(labelWords);
  const groups: { words: string[]; from: number; to: number }[] = [];
  for (const { 0: word, index } of text.matchAll(/[a-z]+|\d+/g)) {
    if (!labels.some((label) => saysLabelWord(word, label))) continue;
    const last = groups.at(-1);
    const to = index + word.length;
    if (last !== undefined && /^[\s-]*$/.test(text.slice(last.to, index))) {
      last.words.push(word);
      last.to = to;
    } else {
      groups.push({ words: [word], from: index, to });
    }
  }

  let masked = '';
  let done = 0;
  for (const { from, to } of groups) {
    masked += `${text.slice(done, from).replace(/#/g, ' ')}#`;
    done = to;
  }
  masked += text.slice(done).replace(/#/g, ' ');
  return {
    text,
    plain: PLAIN_STEPS.reduce((plain, [found, by]) => plain.replace(found, by), masked),
    mentions: groups.map(({ words }, at) => ({ fits: fitting(words, context), at })),
  };
}

/**
 * The items a piece names, each once. Words that fit several items are left out when the piece also
 * names one of those clearly: "the coffee, the instant one".
 */
export function namedIn({ mentions }: Piece): readonly Mention[] {
  const clear = new Set(mentions.flatMap(({ fits }) => (fits.length === 1 ? fits : [])));
  const seen = new Set<IntentRef>();
  return mentions.filter(({ fits }) => {
    const [only] = fits;
    if (fits.length !== 1 || only === undefined) return !fits.some((ref) => clear.has(ref));
    if (seen.has(only)) return false;
    seen.add(only);
    return true;
  });
}

/**
 * The item an utterance that names none is about: the only one on the bill of a pending question, else
 * the one that the most recent turn naming any item names, when it names exactly one. Nothing else: a
 * lone item on the bill is not assumed, and a turn naming two items is not reached past. An item of
 * the store that a question only offered is not one that was spoken of, so "it" never means that.
 */
export function itemBefore(context: IntentContext): IntentRef | undefined {
  const offered = context.pendingClarification?.refs ?? [];
  const [pending, another] = offered.filter((ref) => !isStoreRef(ref));
  if (pending !== undefined && another === undefined) return pending;
  for (const { text } of [...context.recentTurns].reverse()) {
    const refs = fitting(text.toLowerCase().match(/[a-z]+|\d+/g) ?? [], context);
    if (refs.length > 0) return refs.length === 1 ? refs[0] : undefined;
  }
  return undefined;
}
