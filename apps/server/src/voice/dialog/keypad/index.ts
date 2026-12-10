import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import type { CallMode, KeyResolution, KeyTable, Keypad, KeypadContext } from '../types.js';
import { KEY_TABLES } from './tables.js';

export {
  GUIDED_QUANTITY_ENTRY,
  contextInputs,
  pairingCodeEntry,
  type CodeEntry,
  type ContextInput,
  type ContextInputTiming,
  type QuantityEntry,
} from './input.js';

const NO_ACTION: KeyResolution = Object.freeze({ kind: 'noAction' });
const SILENT: KeyResolution = Object.freeze({ kind: 'silent' });

function isDtmfKey(value: unknown): value is DtmfKey {
  return typeof value === 'string' && (DTMF_KEYS as readonly string[]).includes(value);
}

/** The table of a context for a call of a mode, or null before a mode is chosen. */
function tableOf(context: KeypadContext, mode: CallMode | null): KeyTable {
  const tables = Object.hasOwn(KEY_TABLES, context) ? KEY_TABLES[context] : undefined;
  const slot = mode ?? 'none';
  if (tables === undefined || !Object.hasOwn(tables, slot)) {
    throw new RangeError('There is no key table for that context and mode.');
  }
  return tables[slot];
}

/**
 * The key table of every keypad context, and the one lookup of what a key does in a context
 * (docs/FEATURES.md, section 6.2). The tables are frozen data, in `tables.ts`; the lookup only
 * reads them: a key the table lists as acting gives its action, a key it lists as silent gives
 * `silent`, and every other key has no action.
 *
 * Every context and mode of the types, null included, has a table, and every key has an answer. A
 * context, mode or key outside the types is a programming error and is refused with a RangeError
 * whose text never repeats the value.
 */
export const keypad: Keypad = Object.freeze({
  table: tableOf,

  resolve(context: KeypadContext, mode: CallMode | null, key: DtmfKey): KeyResolution {
    const table = tableOf(context, mode);
    if (!isDtmfKey(key)) throw new RangeError('That is not a keypad key.');
    const action = table.keys[key];
    if (action !== undefined) {
      const resolution: KeyResolution = { kind: 'action', action };
      return Object.freeze(resolution);
    }
    return table.silent.includes(key) ? SILENT : NO_ACTION;
  },
});
