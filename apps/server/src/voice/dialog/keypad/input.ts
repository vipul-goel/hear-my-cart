import { MAX_QUANTITY, type InputMode } from '@hear-my-cart/contracts';
import { PAIRING_CODE_DIGITS } from '@hear-my-cart/domain/pairing';

import type { TimingConfig } from '../../../config/index.js';
import type { DigitCollection } from '../../session/types.js';
import type { KeypadContext } from '../types.js';

/*
 * How the call takes input in each keypad context (docs/TRD.md, section 9.1; docs/FEATURES.md,
 * section 6.3). One input mode is active at a time: a menu, a code entry, a quantity entry, or open
 * conversation. Only speech that arrives in conversation mode may be sent to the language model,
 * and the welcome and every pairing context are a menu or the code entry: speech before a mode is
 * chosen, or before pairing completes, is never for the model (F01). A digit entry takes its
 * digits before any key is read as a hotkey.
 */

/** What the call's input modes are set to while the call is in a context. */
export type ContextInput =
  /** Handed to `setMode`: menu keys, or open conversation. */
  | { readonly kind: 'mode'; readonly mode: Extract<InputMode, 'menu' | 'conversation'> }
  /** Handed to `collect`: a digit entry, which takes every key but a code entry's `#`. */
  | { readonly kind: 'collect'; readonly collection: DigitCollection };

/** The one timing the inputs depend on: how long a partial code is kept after its last digit. */
export type ContextInputTiming = Pick<TimingConfig, 'codeEntryIdleMs'>;

export type CodeEntry = Extract<DigitCollection, { readonly mode: 'codeDigits' }>;
export type QuantityEntry = Extract<DigitCollection, { readonly mode: 'quantityDigits' }>;

/**
 * The pairing code entry: exactly six digits, submitted on the sixth. `*` clears the digits typed
 * so far, and so does the configured time without a digit (10 seconds by default); neither counts as
 * an attempt (F01; docs/FEATURES.md, section 8). `#` has no action here: the entry leaves it to the
 * call flow, the digits stay, and that time still runs from the last digit.
 */
export function pairingCodeEntry(timing: ContextInputTiming): CodeEntry {
  return Object.freeze({
    mode: 'codeDigits',
    length: PAIRING_CODE_DIGITS,
    idleClearMs: timing.codeEntryIdleMs,
  });
}

/**
 * The guided quantity entry: digits, then `#` (docs/FEATURES.md, section 6.4). A valid quantity
 * has at most two digits, 0 to 99; a longer entry is handed over whole, to be refused with a new
 * prompt (section 6.4).
 */
export const GUIDED_QUANTITY_ENTRY: QuantityEntry = Object.freeze({
  mode: 'quantityDigits',
  maxDigits: String(MAX_QUANTITY).length,
});

const MENU = Object.freeze({ kind: 'mode', mode: 'menu' } as const satisfies ContextInput);
const CONVERSATION = Object.freeze({
  kind: 'mode',
  mode: 'conversation',
} as const satisfies ContextInput);
const QUANTITY = Object.freeze({
  kind: 'collect',
  collection: GUIDED_QUANTITY_ENTRY,
} as const satisfies ContextInput);

/**
 * The input of every context, as data, with the code entry's idle time from the configuration.
 * - `welcome`: a menu. Speech there is not for the model (F01).
 * - `pairingCode`: the code entry. Its digits are never hotkeys, and speech during it is not for
 *   the model (EC-PAIR-04, EC-PAIR-05 in docs/EDGE_CASES.md).
 * - `pairingReadback`: a menu. The connect-or-reject choice is an ordinary menu key (F01).
 * - `pairingWait`: a menu. Pairing completes only when the cashier accepts.
 * - `linked`: open conversation.
 * - `guidedItems`, `guidedAction`: menus. The guided request menu is the keypad path to a change
 *   (section 6.4); speech there is not for the model.
 * - `guidedQuantity`: the quantity entry. Its digits are never hotkeys (EC-PAUSE-18).
 * - `draftConfirmation`: open conversation. Speech over a readback may be a new request, which
 *   replaces the draft, so it is for the model (section 6.5; EC-CONS-08, EC-CONS-09). Speech never
 *   consents: only the consent gate's fresh 1 does.
 * - `withdrawalConfirmation`: open conversation, as for a readback: the same gate, on a call whose
 *   questions still work while a request is open (F05). Speech never withdraws.
 */
export function contextInputs(
  timing: ContextInputTiming,
): Readonly<Record<KeypadContext, ContextInput>> {
  const code = Object.freeze({
    kind: 'collect',
    collection: pairingCodeEntry(timing),
  } as const satisfies ContextInput);
  return Object.freeze({
    welcome: MENU,
    pairingCode: code,
    pairingReadback: MENU,
    pairingWait: MENU,
    linked: CONVERSATION,
    guidedItems: MENU,
    guidedAction: MENU,
    guidedQuantity: QUANTITY,
    draftConfirmation: CONVERSATION,
    withdrawalConfirmation: CONVERSATION,
  } satisfies Record<KeypadContext, ContextInput>);
}
