import type {
  BasketView,
  DraftRefusal,
  LineFacts,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import type { ClarifyQuestion, RecoveryReason, Resolution, ResolveRefusal } from '../types.js';
import { itemIdOf } from './items.js';

/*
 * The words for the resolutions the resolver words itself: a question back, a refusal and the
 * recovery prompt. They are filled from the resolution and the view as it is when they are said,
 * never from what the caller or the model said. Item names are the catalog's spoken names. A fact
 * about the bill (a quantity, or that an item is not on it) is said only when that view is
 * available and shows it; otherwise the words say only that nothing was sent.
 *
 * The recovery prompt and the refusal of an unsupported request are the lines for words the call
 * could not take up, and each has three forms (`FailureForm`), which the conversation chooses:
 * - `first`: the first such failure in a row. It says what to say and names no key;
 * - `later`: from the second in a row on, and while speech is paused. It names the keys;
 * - `waiting`: while a confirmation waits for its answer. The line is said alone, since the question
 *   of the confirmation is read again right after it (`ConsentGate.understood`). Once the gate has
 *   given up on that question (`Confirmation.gaveUp`) none follows: the first failure in a row for it
 *   then has the `first` form, and for every later one the conversation puts what the caller can do
 *   about the question after this one.
 * The line after a second question back on the same task has no first form: it is the keypad that it
 * offers. Every other refusal is worded the same in every form.
 */

const NOTHING_SENT = 'Nothing was sent.';

/** The question when the call needs a count: said exactly so. */
export const HOW_MANY_REMAIN = 'How many should remain?';

/** The keypad options of a failure line from the second failure in a row on. */
export const KEYPAD_OPTIONS = 'Press the hash key for the keypad menu, or 0 for help.';
/** What a first failure asks for. It names no key. */
export const SAY_IT_AGAIN = 'Please say it again.';

const SORRY = "Sorry, I didn't catch that.";
const USE_THE_KEYPAD = 'You can use the keypad instead.';
const CLARIFICATION_LIMIT = `${USE_THE_KEYPAD} ${KEYPAD_OPTIONS}`;

const CANNOT_HELP = "I can't help with that.";
const HELP_KEY = 'Press 0 for help.';
const SAY_HELP = 'Say help to hear what you can ask.';

/**
 * How a line for words the call could not take up is said: at the first failure in a row, from the
 * second on, or while a confirmation waits for its answer (see above for the one whose question the
 * gate has given up on).
 */
export type FailureForm = 'first' | 'later' | 'waiting';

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
 * null when it cannot be said. The words for `noChange` (`refusalText`) and what they state of the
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
 * Why nothing is drafted:
 * - unsupported: at the first failure in a row "I can't help with that. Say help to hear what you
 *   can ask."; from the second on "I can't help with that. Press 0 for help."; while a confirmation
 *   waits, "I can't help with that." alone (`form`, the later form when left out);
 * - two tasks: "Please ask for one thing at a time.";
 * - not on the bill: "Filter coffee is not on the bill.", said only while the view shows that;
 * - out of range: "A quantity must be from zero to ninety-nine. Nothing was sent.";
 * - no change: "Nothing was sent. The bill shows two packets of instant coffee.", the quantity as
 *   the view shows it now, with no claim that it is what the caller asked for;
 * - no facts: "I cannot check the bill right now.";
 * - words cut short, or with something taken out of them: "I could not use all of what you said.
 *   Nothing was sent.";
 * - a question, a report or a negation: "I did not take that as a request. Nothing was sent.";
 * - an answer that declines: "All right. Nothing was sent.";
 * - a price of the caller's own: "You can ask the cashier to check a price, but not to set one.
 *   Nothing was sent.".
 * When the view does not back the fact (it is unavailable, the line is gone, or the item is on the
 * bill after all), the words are only "Nothing was sent.".
 */
export function refusalText(
  view: BasketView,
  reason: ResolveRefusal,
  item: SpokenItem | null,
  form: FailureForm = 'later',
): string {
  switch (reason) {
    case 'unsupported':
      if (form === 'waiting') return CANNOT_HELP;
      return `${CANNOT_HELP} ${form === 'first' ? SAY_HELP : HELP_KEY}`;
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
    case 'notAllHeard':
      return `I could not use all of what you said. ${NOTHING_SENT}`;
    case 'notARequest':
      return `I did not take that as a request. ${NOTHING_SENT}`;
    case 'declined':
      return `All right. ${NOTHING_SENT}`;
    case 'noOwnPrice':
      return `You can ask the cashier to check a price, but not to set one. ${NOTHING_SENT}`;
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
 * same task, "You can use the keypad instead.". By `form` (the later form when left out):
 * - `first`: "Sorry, I didn't catch that. Please say it again.";
 * - `later`: "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
 * - `waiting`: each by itself. It names no key and nothing that waits: what follows it, the question
 *   of the confirmation or how to hear it again, is not said here.
 * The line after a second question back offers the keypad, so it names the keys in both other forms.
 */
export function recoveryText(reason: RecoveryReason, form: FailureForm = 'later'): string {
  const twice = reason === 'clarificationLimit';
  if (form === 'waiting') return twice ? USE_THE_KEYPAD : SORRY;
  if (twice) return CLARIFICATION_LIMIT;
  return `${SORRY} ${form === 'first' ? SAY_IT_AGAIN : KEYPAD_OPTIONS}`;
}

/**
 * The words for a resolution the resolver words itself: a question back, a refusal or the
 * recovery prompt. The refusal of an unsupported request and the recovery prompt are said in the
 * form given (`FailureForm`, the later form when left out); every other line here is worded the same
 * in each. Null for every other resolution, which another dialog words.
 */
export function resolutionText(
  view: BasketView,
  resolution: Resolution,
  form: FailureForm = 'later',
): string | null {
  switch (resolution.kind) {
    case 'clarify':
      return clarifyText(resolution.question);
    case 'refuse':
      return refusalText(view, resolution.reason, resolution.item, form);
    case 'recover':
      return recoveryText(resolution.reason, form);
    default:
      return null;
  }
}
