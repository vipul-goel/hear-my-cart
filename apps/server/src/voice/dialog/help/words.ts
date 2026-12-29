import { PAIRING_CODE_DIGITS } from '@hear-my-cart/domain/pairing';

import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import { countInWords } from '../resolve/spoken.js';
import type { GuidedAction, KeyAction, KeyTable, KeypadContext } from '../types.js';

/*
 * The words of help and repeat (docs/FEATURES.md, F03 and sections 6.1, 6.2 and 6.6). Help says
 * the keys of one key table, in key order: 0 to 9, then star, then the hash key. The table is the
 * only list of keys: a key the table lists as acting is said with what it does, and a silent key or
 * a key with no action is never said. Keys are said as digits, `star` and `the hash key`; counts
 * are said in words. Nothing here needs the language model. In a draft's confirmation, what 7 does
 * follows whether the call can check the bill as the words are said, which the caller passes
 * (`canCheckBill`, true when left out): "7 to hear the request again" while it can, and "7 to try
 * again" while it cannot, since a 7 then gets the words said in place of a reading. A withdraw
 * offer's 7 is "to hear the offer again" either way.
 */

/** What 7 says when no answer has been given yet. */
export const NOTHING_TO_REPEAT = 'There is nothing to repeat yet.';

const TO_HEAR_THE_KEYS = 'To hear the keys, say, which keys.';

/**
 * Help for a caller who asks for it in speech: what can be said where the call stands as the line
 * is sent. None of these lines names a key; each says how to hear them.
 * - `staffed`: a staffed call with no request open;
 * - `solo`: a solo demo with no request open, which also says how the demo is ended;
 * - `requestOpen`: a request is open, and no confirmation waits;
 * - `questionWaits`: a confirmation waits for its answer. Its question is read again after it.
 * - `requestUnchecked`: a request waits while the bill cannot be checked. Its question cannot be
 *   read then, so no yes can count, and a question about the bill gets no fact: the line offers the
 *   no alone. It comes before the two below. An offer to withdraw is read without the bill, and has
 *   no such line.
 * - `gaveUpRequest` and `gaveUpOffer`: a request, or an offer to withdraw one, waits, and the call
 *   has said that it still cannot tell whether its question was heard. No yes can count until a
 *   reading has been heard to its end, so the line offers none, and no question follows it.
 */
export const SPOKEN_HELP = Object.freeze({
  staffed: `You can ask, what is my total, or, how many coffees. You can also say, change the coffee to one. ${TO_HEAR_THE_KEYS}`,
  solo: `You can ask, what is my total. You can also say, change the coffee to one, or, when you are done, I'm finished. ${TO_HEAR_THE_KEYS}`,
  requestOpen: `You can ask, what is my total, or, what is the status of my request. ${TO_HEAR_THE_KEYS}`,
  questionWaits: `You can say yes or no, or ask about your bill. ${TO_HEAR_THE_KEYS}`,
  requestUnchecked: `You can say no to cancel your request. ${TO_HEAR_THE_KEYS}`,
  gaveUpRequest: `You can say no to cancel your request, or ask about your bill. ${TO_HEAR_THE_KEYS}`,
  gaveUpOffer: `You can say no to keep your request, or ask about your bill. ${TO_HEAR_THE_KEYS}`,
});

/** Where the call stands for spoken help (`SPOKEN_HELP`). */
export type SpokenHelp = keyof typeof SPOKEN_HELP;

/** What help says in a context where no key acts. */
export const NO_KEYS = 'There are no keys to press right now.';

/** How a key is said. */
export function keyName(key: DtmfKey): string {
  switch (key) {
    case '*':
      return 'star';
    case '#':
      return 'the hash key';
    default:
      return key;
  }
}

/** What the guided menu's action keys do, as the menu itself says it. */
const GUIDED_ACTION_WORDS: Readonly<Record<GuidedAction, string>> = Object.freeze({
  quantity: 'to change the quantity',
  remove: 'to remove it',
  priceReview: 'for a price review',
  discountReview: 'for a discount review',
});

/**
 * What an acting key does, said after the key: "for the total", "to cancel it". Null for the keys
 * of a digit entry, which help says as one instruction instead.
 */
function whatItDoes(
  action: KeyAction,
  context: KeypadContext,
  paused: boolean,
  canCheckBill: boolean,
): string | null {
  switch (action.kind) {
    case 'repeatChoices':
      return 'to hear these choices again';
    case 'chooseMode':
      return action.mode === 'solo' ? 'for a solo demo' : 'for a staffed checkout';
    case 'codeDigit':
    case 'quantityDigit':
    case 'endQuantity':
      return null;
    case 'clearCode':
      return 'to clear the entry';
    case 'connect':
      return 'to connect';
    case 'reject':
      return 'to reject';
    case 'help':
      return 'to hear these keys again';
    case 'total':
      return 'for the total';
    case 'latestChanges':
      return 'for the latest changes';
    case 'discounts':
      return 'for discounts';
    case 'requestStatus':
      return 'for your request status';
    case 'repeat':
      return 'to repeat the last answer';
    case 'pause':
      return paused ? 'to resume speech' : 'to pause speech';
    case 'guidedMenu':
      return 'for the keypad menu';
    case 'soloSignal':
      return action.signal === 'reviewTotal'
        ? 'for a review total'
        : 'to have the simulated cashier review your request';
    case 'chooseItem':
      return 'to choose this item';
    case 'nextItem':
      return 'for the next item';
    case 'back':
      return context === 'guidedItems'
        ? 'to leave the menu'
        : context === 'guidedAction'
          ? 'to go back to the item list'
          : 'to go back';
    case 'chooseAction':
      return GUIDED_ACTION_WORDS[action.action];
    case 'send':
      return 'to send the request';
    case 'cancel':
      return 'to cancel it';
    case 'repeatReadback':
      if (context === 'withdrawalConfirmation') return 'to hear the offer again';
      return canCheckBill ? 'to hear the request again' : 'to try again';
    case 'withdraw':
      return 'to withdraw the request';
    case 'keepRequest':
      return 'to keep it';
  }
}

/** "a", "a, or b", "a, b, or c": the way the call's other menus list their keys. */
function listed(parts: readonly string[]): string {
  if (parts.length < 2) return parts.join('');
  return `${parts.slice(0, -1).join(', ')}, or ${parts.at(-1) ?? ''}`;
}

/** The instruction for a digit entry, when the table has one. */
function entryInstruction(table: KeyTable): string | null {
  const actions = DTMF_KEYS.flatMap((key) => {
    const action = table.keys[key];
    return action === undefined ? [] : [{ key, action }];
  });
  if (actions.some(({ action }) => action.kind === 'codeDigit')) {
    const digits = countInWords(PAIRING_CODE_DIGITS);
    return digits === null ? 'Enter the pairing code.' : `Enter the ${digits}-digit pairing code.`;
  }
  if (actions.some(({ action }) => action.kind === 'quantityDigit')) {
    const end = actions.find(({ action }) => action.kind === 'endQuantity');
    return end === undefined
      ? 'Enter the new quantity.'
      : `Enter the new quantity, then press ${keyName(end.key)}.`;
  }
  return null;
}

/**
 * Help for one key table: the digit entry first, when there is one, then every other key that
 * acts, in key order. `paused` says whether speech is paused now, for what star does.
 * `canCheckBill` says whether the call can check the bill now, for what 7 does in a draft's
 * confirmation: "7 to try again" while it cannot.
 *
 * "Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6
 * for your request status, 7 to repeat the last answer, star to pause speech, or the hash key for
 * the keypad menu."
 */
export function helpWords(table: KeyTable, paused: boolean, canCheckBill = true): string {
  const presses: string[] = [];
  for (const key of DTMF_KEYS) {
    const action = table.keys[key];
    if (action === undefined) continue;
    const does = whatItDoes(action, table.context, paused, canCheckBill);
    if (does !== null) presses.push(`${keyName(key)} ${does}`);
  }
  const sentences: string[] = [];
  const entry = entryInstruction(table);
  if (entry !== null) sentences.push(entry);
  if (presses.length > 0) sentences.push(`Press ${listed(presses)}.`);
  return sentences.length === 0 ? NO_KEYS : sentences.join(' ');
}
