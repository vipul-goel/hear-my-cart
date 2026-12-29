import type {
  BasketView,
  DraftRefusal,
  LineFacts,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import { waitingReminder, type WaitingStage, type WaitingSubject } from '../draft/waiting.js';
import type { ClarifyQuestion, RecoveryReason, Resolution, ResolveRefusal } from '../types.js';
import { itemIdOf } from './items.js';

/*
 * The words for the resolutions the resolver words itself: a question back, a refusal and the
 * recovery prompt. They are filled from the resolution and the view as it is when they are said,
 * never from what the caller or the model said. Item names are the catalog's spoken names. A fact
 * about the bill (a quantity, or that an item is not on it) is said only when that view is
 * available and shows it; otherwise the words say only that nothing was sent. A refusal and the
 * recovery prompt are also worded by the confirmation waiting for its answer when they are said, if
 * one is: a refusal is followed in the same line by what is still waiting (`withReminder`), but the
 * recovery prompt and the refusal of an unsupported request name neither what waits nor a key, since
 * the question of the confirmation is read again right after them. For a draft, the words for 7 after
 * a refusal also follow whether the call can check the bill when they are said, which the caller
 * passes (`canCheckBill`, true when left out): "7 to try again" while it cannot, since a 7 then gets
 * the words said in place of a reading (`../draft/waiting.ts`).
 */

const NOTHING_SENT = 'Nothing was sent.';

/** The question when the call needs a count: said exactly so. */
export const HOW_MANY_REMAIN = 'How many should remain?';

const KEYPAD_OPTIONS = 'Press the hash key for the keypad menu, or 0 for help.';

const SORRY = "Sorry, I didn't catch that.";
const USE_THE_KEYPAD = 'You can use the keypad instead.';
const RECOVERY = `${SORRY} ${KEYPAD_OPTIONS}`;
const CLARIFICATION_LIMIT = `${USE_THE_KEYPAD} ${KEYPAD_OPTIONS}`;

const CANNOT_HELP = "I can't help with that.";
const HELP_KEY = 'Press 0 for help.';

/**
 * A confirmation waiting for its answer as a line is said: what waits, the state it is in then
 * (`../draft/waiting.ts`), and the item its request is for, which the words after a refusal name.
 * For the recovery prompt it matters only that one waits.
 */
export interface WaitingConfirmation {
  readonly subject: WaitingSubject;
  readonly stage: WaitingStage;
  /** The catalog's item the request is for; null or left out when there is none. */
  readonly item?: SpokenItem | null;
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

/**
 * "two packets of instant coffee", from the view as it is now, and the line that quantity is of;
 * null when it cannot be said. The words for `noChange` (`refusalWords`) and what they state of the
 * bill (`statedByRefusal`) both come from here.
 */
function quantityOnBill(
  view: BasketView,
  item: SpokenItem | null,
): { readonly lineId: LineFacts['lineId']; readonly words: string } | null {
  const line = item === null ? null : shownOnBill(view, item)?.line;
  if (line === undefined || line === null) return null;
  const count = countInWords(line.quantity);
  if (count === null) return null;
  const unit = line.quantity === 1 ? line.item.unit : line.item.unitPlural;
  return { lineId: line.lineId, words: `${count} ${unit} of ${line.item.spokenName}` };
}

/**
 * A refusal, then in the same line what is still waiting for its answer and the keys that act on it
 * (`waitingReminder`), worded by `waiting`, the confirmation as it stands when the line is said:
 * for example "A quantity must be from zero to ninety-nine. Nothing was sent. Your request for tea
 * is still waiting. Press 1 to send it, 2 to cancel, or 7 to hear it again.", or "... or 7 to try
 * again." for a draft while the bill cannot be checked (`canCheckBill` false). The refusal alone
 * when nothing waits, and while the confirmation is being read, when no key is named.
 */
export function withReminder(
  refusal: string,
  waiting: WaitingConfirmation | null,
  canCheckBill = true,
): string {
  if (waiting === null) return refusal;
  const reminder = waitingReminder(
    waiting.subject,
    waiting.item ?? null,
    waiting.stage,
    canCheckBill,
  );
  return reminder === null ? refusal : `${refusal} ${reminder}`;
}

/**
 * Why nothing is drafted, followed in the same line by what is still waiting, if anything
 * (`withReminder`), but for the first:
 * - unsupported: "I can't help with that. Press 0 for help."; while a confirmation waits, "I can't
 *   help with that." alone, in every state of it, since 0 does nothing then and the question of the
 *   confirmation is read again right after it (`ConsentGate.understood`);
 * - two tasks: "Please ask for one thing at a time.";
 * - not on the bill: "Filter coffee is not on the bill.", said only while the view shows that;
 * - out of range: "A quantity must be from zero to ninety-nine. Nothing was sent.";
 * - no change: "Nothing was sent. The bill shows two packets of instant coffee.", the quantity as
 *   the view shows it now, with no claim that it is what the caller asked for;
 * - no facts: "I cannot check the bill right now.".
 * When the view does not back the fact (it is unavailable, the line is gone, or the item is on the
 * bill after all), the words are only "Nothing was sent.". `waiting` is the confirmation waiting
 * for its answer as the words are said, or null when none is. `canCheckBill` is whether the call can
 * check the bill as they are said, for the words for 7 of a draft still waiting (`withReminder`).
 */
export function refusalText(
  view: BasketView,
  reason: ResolveRefusal,
  item: SpokenItem | null,
  waiting: WaitingConfirmation | null = null,
  canCheckBill = true,
): string {
  if (reason === 'unsupported') {
    return waiting === null ? `${CANNOT_HELP} ${HELP_KEY}` : CANNOT_HELP;
  }
  return withReminder(refusalWords(view, reason, item), waiting, canCheckBill);
}

/** The words of a refusal that what is still waiting can follow. */
function refusalWords(
  view: BasketView,
  reason: Exclude<ResolveRefusal, 'unsupported'>,
  item: SpokenItem | null,
): string {
  switch (reason) {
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
      const onBill = quantityOnBill(view, item);
      return onBill === null ? NOTHING_SENT : `${NOTHING_SENT} The bill shows ${onBill.words}.`;
    }
    case 'unavailable':
      return 'I cannot check the bill right now.';
  }
}

/**
 * The questions about the bill whose answers a refusal's words give, for the call's record of
 * spoken facts (`Utterance.states`). It holds for the words `refusalText` gives for this reason and
 * item from this view, also as `resolutionText` and the draft dialog (`draftRefusalText`) say them,
 * so it is given the view those words were worked out from:
 * - `noChange`: the quantity of the line that "The bill shows two packets of instant coffee." is
 *   about. Nothing when the words are only "Nothing was sent.";
 * - every other reason: nothing. "Filter coffee is not on the bill." does give a fact, and the bill
 *   shows no line of that item to ask about.
 * What may follow a refusal in the same line (`withReminder`) gives no fact of the bill.
 */
export function statedByRefusal(
  view: BasketView,
  reason: ResolveRefusal | DraftRefusal,
  item: SpokenItem | null,
): readonly Question[] {
  const onBill = reason === 'noChange' ? quantityOnBill(view, item) : null;
  return onBill === null ? [] : [{ field: 'quantity', lineId: onBill.lineId }];
}

/**
 * The short recovery prompt: "Sorry, I didn't catch that.", or after a second question back on the
 * same task, "You can use the keypad instead.". With no confirmation waiting, each is followed by
 * the keypad options: "Press the hash key for the keypad menu, or 0 for help.". While one waits,
 * each is said alone, in every state of it: the question of the confirmation is read again right
 * after it (`ConsentGate.understood`), so it names no key and nothing that waits.
 */
export function recoveryText(
  reason: RecoveryReason,
  waiting: WaitingConfirmation | null = null,
): string {
  const twice = reason === 'clarificationLimit';
  if (waiting !== null) return twice ? USE_THE_KEYPAD : SORRY;
  return twice ? CLARIFICATION_LIMIT : RECOVERY;
}

/**
 * The words for a resolution the resolver words itself: a question back, a refusal or the
 * recovery prompt. A refusal and the recovery prompt are worded by `waiting`, the confirmation
 * waiting for its answer as the words are said, if any. What still waits follows a refusal alone,
 * and there `canCheckBill`, whether the call can check the bill then, decides the words for 7 of a
 * draft. A question back is worded the same either way. Null for every other resolution, which
 * another dialog words.
 */
export function resolutionText(
  view: BasketView,
  resolution: Resolution,
  waiting: WaitingConfirmation | null = null,
  canCheckBill = true,
): string | null {
  switch (resolution.kind) {
    case 'clarify':
      return clarifyText(resolution.question);
    case 'refuse':
      return refusalText(view, resolution.reason, resolution.item, waiting, canCheckBill);
    case 'recover':
      return recoveryText(resolution.reason, waiting);
    default:
      return null;
  }
}
