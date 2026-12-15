import type { BasketView, LineFacts, SpokenItem } from '../../../services/facade.js';
import {
  menuOnceEnded,
  repeatOrEndKeys,
  stoppedKeys,
  type WaitingStage,
  type WaitingSubject,
} from '../draft/waiting.js';
import type { ClarifyQuestion, RecoveryReason, Resolution, ResolveRefusal } from '../types.js';
import { itemIdOf } from './items.js';

/*
 * The words for the resolutions the resolver words itself: a question back, a refusal and the
 * recovery prompt. They are filled from the resolution and the view as it is when they are said,
 * never from what the caller or the model said. Item names are the catalog's spoken names. A fact
 * about the bill (a quantity, or that an item is not on it) is said only when that view is
 * available and shows it; otherwise the words say only that nothing was sent. The recovery prompt
 * is also worded by the confirmation waiting for its key when it is said, if one is.
 */

const NOTHING_SENT = 'Nothing was sent.';

/** The question when the call needs a count: said exactly so. */
export const HOW_MANY_REMAIN = 'How many should remain?';

const KEYPAD_OPTIONS = 'Press the hash key for the keypad menu, or 0 for help.';

const SORRY = "Sorry, I didn't catch that.";
const USE_THE_KEYPAD = 'You can use the keypad instead.';
const RECOVERY = `${SORRY} ${KEYPAD_OPTIONS}`;
const CLARIFICATION_LIMIT = `${USE_THE_KEYPAD} ${KEYPAD_OPTIONS}`;

/**
 * A confirmation waiting for its key as the recovery prompt is said: what waits, and the state it
 * is in then (`../draft/waiting.ts`).
 */
export interface WaitingConfirmation {
  readonly subject: WaitingSubject;
  readonly stage: WaitingStage;
}

const ONES = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
] as const;

const TENS = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
] as const;

/** A count from 0 to 99 in words, or null for anything else. */
export function countInWords(count: number): string | null {
  if (!Number.isSafeInteger(count) || count < 0 || count > 99) return null;
  if (count < 20) return ONES[count] ?? null;
  const tens = TENS[Math.floor(count / 10)] ?? '';
  const ones = count % 10;
  return ones === 0 ? tens : `${tens} ${ONES[ones] ?? ''}`;
}

/** The text with its first letter in capitals, for the start of a sentence. */
function sentenceStart(text: string): string {
  const first = text.charAt(0);
  return `${first.toLocaleUpperCase('en')}${text.slice(1)}`;
}

/** "a", "a or b", "a, b or c". */
function either(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} or ${names.at(-1) ?? ''}`;
}

/** The last word of a spoken name: "coffee" for "instant coffee". */
function lastWord(name: string): string {
  return name.trim().split(/\s+/u).at(-1) ?? '';
}

/**
 * The question back to the caller:
 * - no item: "Which item do you mean?";
 * - one item: "Do you mean instant coffee?";
 * - several: "Which item do you mean: rice or tea?", or "Which coffee do you mean: instant coffee
 *   or filter coffee?" when their names end in the same word;
 * - a count: "How many should remain?".
 */
export function clarifyText(question: ClarifyQuestion): string {
  if (question.kind === 'howManyRemain') return HOW_MANY_REMAIN;
  const names = question.items.map((item) => item.spokenName);
  const [first] = names;
  if (first === undefined) return 'Which item do you mean?';
  if (names.length === 1) return `Do you mean ${first}?`;
  const shared = lastWord(first);
  const sameKind =
    shared.length > 0 && names.every((name) => lastWord(name) === shared && name !== shared);
  return `Which ${sameKind ? shared : 'item'} do you mean: ${either(names)}?`;
}

/**
 * What the view shows of an item: its line on the bill, or null when the item is not on it.
 * Undefined when the view can give no facts.
 */
function shownOnBill(
  view: BasketView,
  item: SpokenItem,
): { readonly line: LineFacts | null } | undefined {
  if (!view.available) return undefined;
  const id = itemIdOf(item);
  const line = view.lines.find(
    (candidate) => candidate.quantity > 0 && itemIdOf(candidate.item) === id,
  );
  return { line: line ?? null };
}

/** "two packets of instant coffee", from the view as it is now; null when it cannot be said. */
function quantityOnBill(view: BasketView, item: SpokenItem): string | null {
  const line = shownOnBill(view, item)?.line;
  if (line === undefined || line === null) return null;
  const count = countInWords(line.quantity);
  if (count === null) return null;
  const unit = line.quantity === 1 ? line.item.unit : line.item.unitPlural;
  return `${count} ${unit} of ${line.item.spokenName}`;
}

/**
 * Why nothing is drafted:
 * - unsupported: "I can't help with that. Press 0 for help.";
 * - two tasks: "Please ask for one thing at a time.";
 * - not on the bill: "Filter coffee is not on the bill.", said only while the view shows that;
 * - out of range: "A quantity must be from zero to ninety-nine. Nothing was sent.";
 * - no change: "Nothing was sent. The bill shows two packets of instant coffee.", the quantity as
 *   the view shows it now, with no claim that it is what the caller asked for;
 * - no facts: "I cannot check the bill right now.".
 * When the view does not back the fact (it is unavailable, the line is gone, or the item is on the
 * bill after all), the words are only "Nothing was sent.".
 */
export function refusalText(
  view: BasketView,
  reason: ResolveRefusal,
  item: SpokenItem | null,
): string {
  switch (reason) {
    case 'unsupported':
      return "I can't help with that. Press 0 for help.";
    case 'oneThingAtATime':
      return 'Please ask for one thing at a time.';
    case 'notOnBill': {
      const shown = item === null ? undefined : shownOnBill(view, item);
      return item !== null && shown?.line === null
        ? `${sentenceStart(item.spokenName)} is not on the bill.`
        : NOTHING_SENT;
    }
    case 'quantityOutOfRange':
      return `A quantity must be from zero to ninety-nine. ${NOTHING_SENT}`;
    case 'noChange': {
      const onBill = item === null ? null : quantityOnBill(view, item);
      return onBill === null ? NOTHING_SENT : `${NOTHING_SENT} The bill shows ${onBill}.`;
    }
    case 'unavailable':
      return 'I cannot check the bill right now.';
  }
}

/**
 * The short recovery prompt: "Sorry, I didn't catch that.", or after a second question back on the
 * same task, "You can use the keypad instead.". With no confirmation waiting, each is followed by
 * the keypad options: "Press the hash key for the keypad menu, or 0 for help.". While one waits,
 * the words follow the state it is in when they are said, and offer only keys that act then: never
 * 1 (the caller's words hold the confirmation, so a 1 would not count) or 0, and the hash key only
 * once the replays have stopped. For a draft:
 * - armed: "Sorry, I didn't catch that. Press 7 to hear your request again, or 2 to cancel it.", or
 *   "You can use the keypad instead. The hash key opens the keypad menu once your request is sent
 *   or cancelled. Press 7 to hear your request again, or 2 to cancel it.";
 * - stopped: the same "Sorry" line, or "You can use the keypad instead. Press 7 to hear the request
 *   again, 2 to cancel it, or the hash key for the keypad menu.";
 * - reading: "Sorry, I didn't catch that." alone, or "You can use the keypad instead. The hash key
 *   opens the keypad menu once your request is sent or cancelled.". Neither offers a key. A
 *   reading follows by itself and gives the keys, or, while the bill cannot be checked, the words
 *   said in its place do: the gate tries the reading again by itself once the caller has spoken. A
 *   confirmation whose state cannot be told for sure, as when the gate cannot be read or the draft
 *   dialog gives nothing for it, counts as being read too: no key is sure to act then.
 * For a withdraw offer the same, with the offer's words: "Press 7 to hear the offer again, or 2 to
 * keep your request.", "once the offer is answered", and "Press 7 to hear the offer again, 2 to
 * keep your request, or the hash key for the keypad menu.". An offer whose request no longer
 * stands as offered counts as being read in every state: nothing is said in place of its readings,
 * and any key ends it.
 */
export function recoveryText(
  reason: RecoveryReason,
  waiting: WaitingConfirmation | null = null,
): string {
  const keypad = reason === 'clarificationLimit';
  if (waiting === null) return keypad ? CLARIFICATION_LIMIT : RECOVERY;
  const { subject, stage } = waiting;
  if (!keypad) return stage === 'reading' ? SORRY : `${SORRY} ${repeatOrEndKeys(subject)}`;
  switch (stage) {
    case 'armed':
      return `${USE_THE_KEYPAD} ${menuOnceEnded(subject)} ${repeatOrEndKeys(subject)}`;
    case 'stopped':
      return `${USE_THE_KEYPAD} ${stoppedKeys(subject)}`;
    case 'reading':
      return `${USE_THE_KEYPAD} ${menuOnceEnded(subject)}`;
  }
}

/**
 * The words for a resolution the resolver words itself: a question back, a refusal or the
 * recovery prompt, the last worded by `waiting`, the confirmation waiting for its key as the words
 * are said, if any. Null for every other resolution, which another dialog words.
 */
export function resolutionText(
  view: BasketView,
  resolution: Resolution,
  waiting: WaitingConfirmation | null = null,
): string | null {
  switch (resolution.kind) {
    case 'clarify':
      return clarifyText(resolution.question);
    case 'refuse':
      return refusalText(view, resolution.reason, resolution.item);
    case 'recover':
      return recoveryText(resolution.reason, waiting);
    default:
      return null;
  }
}
