import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import type { CallMode, KeyAction, KeyTable, KeypadContext } from '../types.js';

/*
 * The key map of every keypad context, as data (docs/FEATURES.md, section 6.2): one table per
 * context and per call mode, and one for a call that has not chosen a mode yet (`none`). The
 * lookup in this folder only reads these tables, and the tests beside them check them against the
 * key map row by row.
 *
 * A table lists the keys that act and the keys that do nothing without a word. Every other key has
 * no action, which the key map answers with one short fixed prompt that points to what 0 does in
 * that context, where 0 does anything.
 *
 * How the key map becomes these tables:
 * - Its rows map to the contexts as the comment on KEYPAD_CONTEXTS says.
 * - On a staffed call 8 and 9 are ignored silently wherever they have no action (the paragraph
 *   after the key map, and F01). In a solo demo they act in the linked call only, as the rows
 *   "Solo only" say, and elsewhere have no action like any other key.
 * - Code and quantity digits are collected before any key is read as a hotkey (section 6.3). In
 *   `pairingCode` the digit entry takes the digits and `*` before the call flow sees them; it leaves
 *   `#`, which has no action there and gets the prompt like any other such key. In `guidedQuantity`
 *   the digit entry takes every key and clears its digits on `*`, so `*` is silent there: never a
 *   hotkey, and never a prompt.
 * - In the two confirmation contexts the consent gate takes every key first. It acts on 1, 2 and 7
 *   and takes every other digit without acting on it, so those digits are silent. It leaves `*` to
 *   the call at any time, which pauses and so cancels an unsent draft (EC-PAUSE-05 and EC-PAUSE-06
 *   in docs/EDGE_CASES.md), and `#` once the replays have stopped, which opens the keypad menu
 *   (EC-CONS-23).
 * - In the guided menu 0 goes back one level (section 6.4): from the action menu to the item list,
 *   and from the item list out of the menu.
 * - The welcome is the same whatever mode the call held, because after three failed codes the call
 *   goes back to the welcome menu and the caller chooses again (F01).
 * - A context the call cannot be in has no key that acts: before a mode is chosen there is only the
 *   welcome, and a solo demo has no pairing.
 */

/** What one table is built from: the keys that act, and the keys that are silent. */
interface Row {
  readonly keys: Readonly<Partial<Record<DtmfKey, KeyAction>>>;
  readonly silent: readonly DtmfKey[];
}

type KeyMap = Row['keys'];

/** The tables of one context: one per call mode, and `none` for before a mode is chosen. */
export type ContextKeyTables = Readonly<Record<CallMode | 'none', KeyTable>>;

const DIGITS = [
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
] as const satisfies readonly DtmfKey[];

/** The same action on every digit. */
function onEveryDigit(action: KeyAction): KeyMap {
  const keys: Partial<Record<DtmfKey, KeyAction>> = {};
  for (const digit of DIGITS) keys[digit] = action;
  return keys;
}

/* The rows of the key map, by context. */

const WELCOME: KeyMap = {
  '0': { kind: 'repeatChoices' },
  '1': { kind: 'chooseMode', mode: 'solo' },
  '2': { kind: 'chooseMode', mode: 'staffed' },
};

/** Exactly six digits, submitted on the sixth; `*` clears the entry. */
const PAIRING_CODE: KeyMap = {
  ...onEveryDigit({ kind: 'codeDigit' }),
  '*': { kind: 'clearCode' },
};

const PAIRING_READBACK: KeyMap = {
  '1': { kind: 'connect' },
  '2': { kind: 'reject' },
};

/** "Linked call" and "Open request". The normal-call 1 never sends or withdraws a request. */
const LINKED: KeyMap = {
  '0': { kind: 'help' },
  '3': { kind: 'total' },
  '4': { kind: 'latestChanges' },
  '5': { kind: 'discounts' },
  '6': { kind: 'requestStatus' },
  '7': { kind: 'repeat' },
  '*': { kind: 'pause' },
  '#': { kind: 'guidedMenu' },
};

/** "Solo only". */
const SOLO_SIGNALS: KeyMap = {
  '8': { kind: 'soloSignal', signal: 'reviewTotal' },
  '9': { kind: 'soloSignal', signal: 'advance' },
};

const GUIDED_ITEMS: KeyMap = {
  '0': { kind: 'back' },
  '1': { kind: 'chooseItem' },
  '2': { kind: 'nextItem' },
};

const GUIDED_ACTION: KeyMap = {
  '0': { kind: 'back' },
  '1': { kind: 'chooseAction', action: 'quantity' },
  '2': { kind: 'chooseAction', action: 'remove' },
  '3': { kind: 'chooseAction', action: 'priceReview' },
  '4': { kind: 'chooseAction', action: 'discountReview' },
};

/** Digits, then `#`. */
const GUIDED_QUANTITY: KeyMap = {
  ...onEveryDigit({ kind: 'quantityDigit' }),
  '#': { kind: 'endQuantity' },
};

/** The keys the consent gate leaves to the call while a confirmation is pending. */
const GATE_RELEASED: KeyMap = {
  '*': { kind: 'pause' },
  '#': { kind: 'guidedMenu' },
};

/** "Readback complete". */
const DRAFT_CONFIRMATION: KeyMap = {
  '1': { kind: 'send' },
  '2': { kind: 'cancel' },
  '7': { kind: 'repeatReadback' },
  ...GATE_RELEASED,
};

/** "Withdraw offer complete": the same gate as a readback. */
const WITHDRAWAL_CONFIRMATION: KeyMap = {
  '1': { kind: 'withdraw' },
  '2': { kind: 'keepRequest' },
  '7': { kind: 'repeatReadback' },
  ...GATE_RELEASED,
};

/** "Staffed": 8 and 9, ignored silently with no prompt. */
const STAFFED_SILENT: readonly DtmfKey[] = ['8', '9'];

/** "Confirmation pending": every digit but 1, 2 and 7 does nothing and is not a hotkey. */
const CONFIRMATION_SILENT: readonly DtmfKey[] = ['0', '3', '4', '5', '6', '8', '9'];

/** A context the call cannot be in with that mode: no key acts. */
const CANNOT_OCCUR: Row = { keys: {}, silent: [] };

/** One table as frozen data. Refuses a key listed both as acting and as silent. */
function keyTable(context: KeypadContext, mode: CallMode | null, row: Row): KeyTable {
  const keys: Partial<Record<DtmfKey, KeyAction>> = {};
  for (const key of DTMF_KEYS) {
    const action = row.keys[key];
    if (action === undefined) continue;
    if (row.silent.includes(key)) {
      throw new Error('A key table lists a key both as acting and as silent.');
    }
    keys[key] = Object.freeze(action);
  }
  return Object.freeze({
    context,
    mode,
    keys: Object.freeze(keys),
    silent: Object.freeze(DTMF_KEYS.filter((key) => row.silent.includes(key))),
  });
}

function contextTables(
  context: KeypadContext,
  rows: Readonly<Record<CallMode | 'none', Row>>,
): ContextKeyTables {
  return Object.freeze({
    none: keyTable(context, null, rows.none),
    staffed: keyTable(context, 'staffed', rows.staffed),
    solo: keyTable(context, 'solo', rows.solo),
  });
}

/** Every context's tables. */
export const KEY_TABLES: Readonly<Record<KeypadContext, ContextKeyTables>> = Object.freeze({
  welcome: contextTables('welcome', {
    none: { keys: WELCOME, silent: [] },
    staffed: { keys: WELCOME, silent: [] },
    solo: { keys: WELCOME, silent: [] },
  }),
  pairingCode: contextTables('pairingCode', {
    none: CANNOT_OCCUR,
    staffed: { keys: PAIRING_CODE, silent: [] },
    solo: CANNOT_OCCUR,
  }),
  pairingReadback: contextTables('pairingReadback', {
    none: CANNOT_OCCUR,
    staffed: { keys: PAIRING_READBACK, silent: STAFFED_SILENT },
    solo: CANNOT_OCCUR,
  }),
  // The key map lists no key for the wait for the cashier to accept the caller.
  pairingWait: contextTables('pairingWait', {
    none: CANNOT_OCCUR,
    staffed: { keys: {}, silent: STAFFED_SILENT },
    solo: CANNOT_OCCUR,
  }),
  linked: contextTables('linked', {
    none: CANNOT_OCCUR,
    staffed: { keys: LINKED, silent: STAFFED_SILENT },
    solo: { keys: { ...LINKED, ...SOLO_SIGNALS }, silent: [] },
  }),
  guidedItems: contextTables('guidedItems', {
    none: CANNOT_OCCUR,
    staffed: { keys: GUIDED_ITEMS, silent: STAFFED_SILENT },
    solo: { keys: GUIDED_ITEMS, silent: [] },
  }),
  guidedAction: contextTables('guidedAction', {
    none: CANNOT_OCCUR,
    staffed: { keys: GUIDED_ACTION, silent: STAFFED_SILENT },
    solo: { keys: GUIDED_ACTION, silent: [] },
  }),
  guidedQuantity: contextTables('guidedQuantity', {
    none: CANNOT_OCCUR,
    staffed: { keys: GUIDED_QUANTITY, silent: ['*'] },
    solo: { keys: GUIDED_QUANTITY, silent: ['*'] },
  }),
  draftConfirmation: contextTables('draftConfirmation', {
    none: CANNOT_OCCUR,
    staffed: { keys: DRAFT_CONFIRMATION, silent: CONFIRMATION_SILENT },
    solo: { keys: DRAFT_CONFIRMATION, silent: CONFIRMATION_SILENT },
  }),
  withdrawalConfirmation: contextTables('withdrawalConfirmation', {
    none: CANNOT_OCCUR,
    staffed: { keys: WITHDRAWAL_CONFIRMATION, silent: CONFIRMATION_SILENT },
    solo: { keys: WITHDRAWAL_CONFIRMATION, silent: CONFIRMATION_SILENT },
  }),
});
