import { readFileSync } from 'node:fs';

import { BASKET_MODES } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import {
  KEYPAD_CONTEXTS,
  type CallMode,
  type KeyResolution,
  type KeypadContext,
} from '../types.js';
import { keypad } from './index.js';

/*
 * The key tables against the key map in docs/FEATURES.md, section 6.2, with its rows mapped to
 * contexts as the comment on KEYPAD_CONTEXTS says, and against the rules after it: a key with no
 * action gets the fixed prompt, except 8 and 9 on a staffed call, which are ignored silently.
 */

const MODES: readonly (CallMode | null)[] = [null, ...BASKET_MODES];
const DIGITS: readonly DtmfKey[] = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
const CONFIRMATIONS: readonly KeypadContext[] = ['draftConfirmation', 'withdrawalConfirmation'];
const PAIRING: readonly KeypadContext[] = ['pairingCode', 'pairingReadback', 'pairingWait'];

/** A resolution in one word: the action's kind with its detail, `noAction` or `silent`. */
function word(resolution: KeyResolution): string {
  if (resolution.kind !== 'action') return resolution.kind;
  const { action } = resolution;
  switch (action.kind) {
    case 'chooseMode':
      return `chooseMode ${action.mode}`;
    case 'soloSignal':
      return `soloSignal ${action.signal}`;
    case 'chooseAction':
      return `chooseAction ${action.action}`;
    default:
      return action.kind;
  }
}

/** What every key does in a context, in words. */
function row(context: KeypadContext, mode: CallMode | null): Record<DtmfKey, string> {
  const words = {} as Record<DtmfKey, string>;
  for (const key of DTMF_KEYS) words[key] = word(keypad.resolve(context, mode, key));
  return words;
}

/** Every key: the ones named, and `rest` for each other key. */
function everyKey(rest: string, named: Partial<Record<DtmfKey, string>>): Record<DtmfKey, string> {
  const words = {} as Record<DtmfKey, string>;
  for (const key of DTMF_KEYS) words[key] = named[key] ?? rest;
  return words;
}

interface KeyMapRow {
  /** The test name: the test-plan item, then the row as the key map states it. */
  readonly name: string;
  /** The row's context and key cells as written in the key map, or null for a rule stated after it. */
  readonly doc: string | null;
  readonly contexts: readonly KeypadContext[];
  readonly modes: readonly (CallMode | null)[];
  readonly keys: readonly DtmfKey[];
  readonly expected: string;
}

/** The key map, row by row, in its order, then the rules stated after it. */
const KEY_MAP_ROWS: readonly KeyMapRow[] = [
  {
    name: '[T01] Welcome, 1: solo demo',
    doc: 'Welcome | 1',
    contexts: ['welcome'],
    modes: MODES,
    keys: ['1'],
    expected: 'chooseMode solo',
  },
  {
    name: '[T01] Welcome, 2: staffed checkout',
    doc: 'Welcome | 2',
    contexts: ['welcome'],
    modes: MODES,
    keys: ['2'],
    expected: 'chooseMode staffed',
  },
  {
    name: '[T01] Welcome, 0: repeat the choices',
    doc: 'Welcome | 0',
    contexts: ['welcome'],
    modes: MODES,
    keys: ['0'],
    expected: 'repeatChoices',
  },
  {
    name: '[T01] Welcome, any other key: the fixed prompt for a key with no action',
    doc: 'Welcome | any other key',
    contexts: ['welcome'],
    modes: MODES,
    keys: ['3', '4', '5', '6', '7', '8', '9', '*', '#'],
    expected: 'noAction',
  },
  {
    name: '[T01] Pairing code, 0 to 9: a digit of the six-digit code',
    doc: 'Pairing code | 0–9',
    contexts: ['pairingCode'],
    modes: ['staffed'],
    keys: DIGITS,
    expected: 'codeDigit',
  },
  {
    name: '[T01] Pairing code, *: clear the entry',
    doc: 'Pairing code | `*`',
    contexts: ['pairingCode'],
    modes: ['staffed'],
    keys: ['*'],
    expected: 'clearCode',
  },
  {
    name: '[T01] Pairing code, #: the fixed prompt for a key with no action',
    doc: 'Pairing code | `#`',
    contexts: ['pairingCode'],
    modes: ['staffed'],
    keys: ['#'],
    expected: 'noAction',
  },
  {
    name: '[T01] Pairing readback, 1: connect',
    doc: 'Pairing readback | 1',
    contexts: ['pairingReadback'],
    modes: ['staffed'],
    keys: ['1'],
    expected: 'connect',
  },
  {
    name: '[T01] Pairing readback, 2: reject',
    doc: 'Pairing readback | 2',
    contexts: ['pairingReadback'],
    modes: ['staffed'],
    keys: ['2'],
    expected: 'reject',
  },
  {
    name: '[T12] Linked call, 0: help',
    doc: 'Linked call | 0',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['0'],
    expected: 'help',
  },
  {
    name: '[T12] Linked call, 3: total',
    doc: 'Linked call | 3',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['3'],
    expected: 'total',
  },
  {
    name: '[T12] Linked call, 4: last changes',
    doc: 'Linked call | 4',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['4'],
    expected: 'latestChanges',
  },
  {
    name: '[T12] Linked call, 5: discounts',
    doc: 'Linked call | 5',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['5'],
    expected: 'discounts',
  },
  {
    name: '[T12] Linked call, 6: request status',
    doc: 'Linked call | 6',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['6'],
    expected: 'requestStatus',
  },
  {
    name: '[T12] Linked call, 7: repeat',
    doc: 'Linked call | 7',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['7'],
    expected: 'repeat',
  },
  {
    name: '[T12] Linked call, *: pause or resume speech interpretation',
    doc: 'Linked call | `*`',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['*'],
    expected: 'pause',
  },
  {
    name: '[T12] Linked call, #: guided request menu',
    doc: 'Linked call | `#`',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['#'],
    expected: 'guidedMenu',
  },
  {
    name: '[T12] Guided request item list, 1: choose this item',
    doc: 'Guided request: item list | 1',
    contexts: ['guidedItems'],
    modes: BASKET_MODES,
    keys: ['1'],
    expected: 'chooseItem',
  },
  {
    name: '[T12] Guided request item list, 2: next item',
    doc: 'Guided request: item list | 2',
    contexts: ['guidedItems'],
    modes: BASKET_MODES,
    keys: ['2'],
    expected: 'nextItem',
  },
  {
    name: '[T12] Guided request item list, 0: back, which leaves the guided menu',
    doc: 'Guided request: item list | 0',
    contexts: ['guidedItems'],
    modes: BASKET_MODES,
    keys: ['0'],
    expected: 'back',
  },
  {
    name: '[T12] Guided request action, 1: quantity',
    doc: 'Guided request: action | 1',
    contexts: ['guidedAction'],
    modes: BASKET_MODES,
    keys: ['1'],
    expected: 'chooseAction quantity',
  },
  {
    name: '[T12] Guided request action, 2: remove',
    doc: 'Guided request: action | 2',
    contexts: ['guidedAction'],
    modes: BASKET_MODES,
    keys: ['2'],
    expected: 'chooseAction remove',
  },
  {
    name: '[T12] Guided request action, 3: price review',
    doc: 'Guided request: action | 3',
    contexts: ['guidedAction'],
    modes: BASKET_MODES,
    keys: ['3'],
    expected: 'chooseAction priceReview',
  },
  {
    name: '[T12] Guided request action, 4: discount review',
    doc: 'Guided request: action | 4',
    contexts: ['guidedAction'],
    modes: BASKET_MODES,
    keys: ['4'],
    expected: 'chooseAction discountReview',
  },
  {
    name: '[T12] Guided request quantity, digits: the new quantity',
    doc: 'Guided request: quantity | digits then `#`',
    contexts: ['guidedQuantity'],
    modes: BASKET_MODES,
    keys: DIGITS,
    expected: 'quantityDigit',
  },
  {
    name: '[T12] Guided request quantity, # after the digits: the new quantity is complete',
    doc: 'Guided request: quantity | digits then `#`',
    contexts: ['guidedQuantity'],
    modes: BASKET_MODES,
    keys: ['#'],
    expected: 'endQuantity',
  },
  {
    name: '[T06] Readback complete, 1: send',
    doc: 'Readback complete | 1',
    contexts: ['draftConfirmation'],
    modes: BASKET_MODES,
    keys: ['1'],
    expected: 'send',
  },
  {
    name: '[T06] Readback complete, 2: cancel',
    doc: 'Readback complete | 2',
    contexts: ['draftConfirmation'],
    modes: BASKET_MODES,
    keys: ['2'],
    expected: 'cancel',
  },
  {
    name: '[T06] Readback complete, 7: repeat the readback',
    doc: 'Readback complete | 7',
    contexts: ['draftConfirmation'],
    modes: BASKET_MODES,
    keys: ['7'],
    expected: 'repeatReadback',
  },
  {
    name: '[T06] Confirmation pending, any other digit: does nothing and is not a hotkey',
    doc: 'Confirmation pending | any other digit',
    contexts: CONFIRMATIONS,
    modes: BASKET_MODES,
    keys: ['0', '3', '4', '5', '6', '8', '9'],
    expected: 'silent',
  },
  {
    name: '[T06] Open request, 6: the status, then an offer to withdraw',
    doc: 'Open request | 6',
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['6'],
    expected: 'requestStatus',
  },
  {
    name: '[T06] Withdraw offer complete, a fresh 1: withdraw',
    doc: 'Withdraw offer complete | 1 (fresh)',
    contexts: ['withdrawalConfirmation'],
    modes: BASKET_MODES,
    keys: ['1'],
    expected: 'withdraw',
  },
  {
    name: '[T06] Withdraw offer complete, 2: keep the request',
    doc: 'Withdraw offer complete | 2',
    contexts: ['withdrawalConfirmation'],
    modes: BASKET_MODES,
    keys: ['2'],
    expected: 'keepRequest',
  },
  {
    name: '[T12] Solo only, 9: advance the simulated cashier',
    doc: 'Solo only | 9',
    contexts: ['linked'],
    modes: ['solo'],
    keys: ['9'],
    expected: 'soloSignal advance',
  },
  {
    name: '[T12] Solo only, 8: request the review total',
    doc: 'Solo only | 8',
    contexts: ['linked'],
    modes: ['solo'],
    keys: ['8'],
    expected: 'soloSignal reviewTotal',
  },
  {
    name: '[T12] Staffed, 8 and 9: ignored silently, with no prompt',
    doc: 'Staffed | 8, 9',
    contexts: ['linked'],
    modes: ['staffed'],
    keys: ['8', '9'],
    expected: 'silent',
  },
  {
    name: '[T06] The normal-call 1 never sends or withdraws a request',
    doc: null,
    contexts: ['linked'],
    modes: BASKET_MODES,
    keys: ['1'],
    expected: 'noAction',
  },
  {
    name: '[T06] A withdraw offer is the same gate as a readback: 7 repeats it',
    doc: null,
    contexts: ['withdrawalConfirmation'],
    modes: BASKET_MODES,
    keys: ['7'],
    expected: 'repeatReadback',
  },
];

/** The cells of one row of a table. */
function cellsOf(line: string): string[] {
  return line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

/**
 * The rows of the key map table in docs/FEATURES.md, section 6.2, as `context | key`. The section
 * may hold other tables: the key map is the one whose header is Context, Key, Action.
 */
function documentedKeyMapRows(): string[] {
  const text = readFileSync(new URL('../../../../../../docs/FEATURES.md', import.meta.url), 'utf8');
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf('### 6.2 Key map');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('### '));
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const section = lines.slice(start + 1, end);
  const headers = section.flatMap((line, index) =>
    line.startsWith('|') && cellsOf(line).join(' | ') === 'Context | Key | Action' ? [index] : [],
  );
  expect(headers, 'one table with the header Context, Key, Action').toHaveLength(1);
  const [header = 0] = headers;
  // The separator row comes after the header; the table ends at the first line that is no row.
  const below = section.slice(header + 1);
  const length = below.findIndex((line) => !line.startsWith('|'));
  const table = length === -1 ? below : below.slice(0, length);
  expect(table.length, 'the separator row and at least one row').toBeGreaterThan(1);
  return table.slice(1).map((line) => {
    const [context = '', key = ''] = cellsOf(line);
    return `${context} | ${key}`;
  });
}

describe('[T12] key tables, against the key map', () => {
  it.each(KEY_MAP_ROWS)('$name', ({ contexts, modes, keys, expected }) => {
    for (const context of contexts) {
      for (const mode of modes) {
        for (const key of keys) {
          const where = `${context}, ${String(mode)}, ${key}`;
          expect(word(keypad.resolve(context, mode, key)), where).toBe(expected);
        }
      }
    }
  });

  it('[T12] every row of the key map in docs/FEATURES.md is checked above, and only those rows', () => {
    const documented = documentedKeyMapRows();
    const checked = KEY_MAP_ROWS.flatMap(({ doc }) => (doc === null ? [] : [doc]));
    expect(documented).toHaveLength(new Set(documented).size);
    expect([...new Set(checked)].sort()).toEqual([...documented].sort());
  });

  it('[T01] welcome: 1 solo, 2 staffed, 0 repeats the choices and every other key has no action, whatever mode the call held', () => {
    const welcome = everyKey('noAction', {
      '0': 'repeatChoices',
      '1': 'chooseMode solo',
      '2': 'chooseMode staffed',
    });
    for (const mode of MODES) expect(row('welcome', mode)).toEqual(welcome);
  });

  it('[T01] pairing code: every digit belongs to the code and none is a hotkey; * clears; # has no action, so it gets the fixed prompt', () => {
    expect(row('pairingCode', 'staffed')).toEqual(
      everyKey('codeDigit', { '*': 'clearCode', '#': 'noAction' }),
    );
  });

  it('[T01] pairing readback: 1 connects and 2 rejects; 8 and 9 are silent; every other key has no action', () => {
    expect(row('pairingReadback', 'staffed')).toEqual(
      everyKey('noAction', { '1': 'connect', '2': 'reject', '8': 'silent', '9': 'silent' }),
    );
  });

  it('[T01] waiting for the cashier to accept: no key acts; 8 and 9 are silent', () => {
    expect(row('pairingWait', 'staffed')).toEqual(
      everyKey('noAction', { '8': 'silent', '9': 'silent' }),
    );
  });

  it('[T12] linked staffed call: 0, 3 to 7, * and # act; 8 and 9 are silent; 1 and 2 have no action', () => {
    expect(row('linked', 'staffed')).toEqual(
      everyKey('noAction', {
        '0': 'help',
        '3': 'total',
        '4': 'latestChanges',
        '5': 'discounts',
        '6': 'requestStatus',
        '7': 'repeat',
        '8': 'silent',
        '9': 'silent',
        '*': 'pause',
        '#': 'guidedMenu',
      }),
    );
  });

  it('[T12] linked solo demo: the same keys, with 9 advancing the simulated cashier and 8 asking for the review total', () => {
    expect(row('linked', 'solo')).toEqual(
      everyKey('noAction', {
        '0': 'help',
        '3': 'total',
        '4': 'latestChanges',
        '5': 'discounts',
        '6': 'requestStatus',
        '7': 'repeat',
        '8': 'soloSignal reviewTotal',
        '9': 'soloSignal advance',
        '*': 'pause',
        '#': 'guidedMenu',
      }),
    );
  });

  it('[T12] guided item list: 1 chooses, 2 moves on, 0 goes back; every other key has no action, and 8 and 9 are silent on a staffed call', () => {
    const items = { '0': 'back', '1': 'chooseItem', '2': 'nextItem' };
    expect(row('guidedItems', 'staffed')).toEqual(
      everyKey('noAction', { ...items, '8': 'silent', '9': 'silent' }),
    );
    expect(row('guidedItems', 'solo')).toEqual(everyKey('noAction', items));
  });

  it('[T12] guided action menu: 1 to 4 choose the action and 0 goes back one level; every other key has no action, and 8 and 9 are silent on a staffed call', () => {
    const actions = {
      '0': 'back',
      '1': 'chooseAction quantity',
      '2': 'chooseAction remove',
      '3': 'chooseAction priceReview',
      '4': 'chooseAction discountReview',
    };
    expect(row('guidedAction', 'staffed')).toEqual(
      everyKey('noAction', { ...actions, '8': 'silent', '9': 'silent' }),
    );
    expect(row('guidedAction', 'solo')).toEqual(everyKey('noAction', actions));
  });

  it('[T12] guided quantity: every digit belongs to the quantity and none is a hotkey; # ends it; * says nothing', () => {
    for (const mode of BASKET_MODES) {
      expect(row('guidedQuantity', mode)).toEqual(
        everyKey('quantityDigit', { '*': 'silent', '#': 'endQuantity' }),
      );
    }
  });

  it('[T06] after a draft readback only 1, 2 and 7 act; every other digit is silent; * pauses and # opens the keypad menu, the two keys the gate leaves to the call', () => {
    for (const mode of BASKET_MODES) {
      expect(row('draftConfirmation', mode)).toEqual(
        everyKey('silent', {
          '1': 'send',
          '2': 'cancel',
          '7': 'repeatReadback',
          '*': 'pause',
          '#': 'guidedMenu',
        }),
      );
    }
  });

  it('[T06] after a withdraw offer only 1, 2 and 7 act; every other digit is silent; * pauses and # opens the keypad menu', () => {
    for (const mode of BASKET_MODES) {
      expect(row('withdrawalConfirmation', mode)).toEqual(
        everyKey('silent', {
          '1': 'withdraw',
          '2': 'keepRequest',
          '7': 'repeatReadback',
          '*': 'pause',
          '#': 'guidedMenu',
        }),
      );
    }
  });

  it('[T06] while a confirmation is pending no digit is read as a hotkey of the linked call', () => {
    const linked = new Set(
      Object.values(keypad.table('linked', 'solo').keys).flatMap((action) =>
        action === undefined ? [] : [action.kind],
      ),
    );
    for (const context of CONFIRMATIONS) {
      for (const mode of BASKET_MODES) {
        for (const digit of DIGITS) {
          const resolution = keypad.resolve(context, mode, digit);
          const kind = resolution.kind === 'action' ? resolution.action.kind : null;
          expect(kind !== null && linked.has(kind), `${context}, ${mode}, ${digit}`).toBe(false);
        }
      }
    }
  });

  it('[T12] on a staffed call 8 and 9 are never acted on and never prompted for, except as digits of a code or a quantity, and at the welcome, where the mode is chosen again', () => {
    for (const context of KEYPAD_CONTEXTS) {
      if (context === 'welcome') continue;
      for (const key of ['8', '9'] as const) {
        const answer = word(keypad.resolve(context, 'staffed', key));
        expect(['silent', 'codeDigit', 'quantityDigit'], `${context}, ${key}`).toContain(answer);
      }
    }
  });

  it('[T12] in a solo demo 8 and 9 act in the linked call only', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const key of ['8', '9'] as const) {
        const answer = word(keypad.resolve(context, 'solo', key));
        if (context === 'linked') expect(answer).toMatch(/^soloSignal /);
        else expect(answer, `${context}, ${key}`).not.toMatch(/^soloSignal /);
      }
    }
  });

  it('[T12] a context the call cannot be in has no key that acts: before a mode is chosen only the welcome exists, and a solo demo has no pairing', () => {
    const nothing = everyKey('noAction', {});
    for (const context of KEYPAD_CONTEXTS) {
      if (context !== 'welcome') expect(row(context, null), context).toEqual(nothing);
    }
    for (const context of PAIRING) expect(row(context, 'solo'), context).toEqual(nothing);
  });
});

describe('[T12] the keypad lookup', () => {
  it('[T12] every context, mode and key has an answer, given without throwing', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of MODES) {
        expect(() => keypad.table(context, mode)).not.toThrow();
        for (const key of DTMF_KEYS) {
          expect(['action', 'noAction', 'silent']).toContain(
            keypad.resolve(context, mode, key).kind,
          );
        }
      }
    }
  });

  it('[T12] resolve gives the table’s answer for every key: its action, silent, or no action', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of MODES) {
        const table = keypad.table(context, mode);
        for (const key of DTMF_KEYS) {
          const action = table.keys[key];
          const answer: KeyResolution =
            action !== undefined
              ? { kind: 'action', action }
              : table.silent.includes(key)
                ? { kind: 'silent' }
                : { kind: 'noAction' };
          expect(keypad.resolve(context, mode, key)).toEqual(answer);
        }
      }
    }
  });

  it('[T12] each table names its context and mode and is frozen data, the same every time it is asked for', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of MODES) {
        const table = keypad.table(context, mode);
        expect(table.context).toBe(context);
        expect(table.mode).toBe(mode);
        expect(keypad.table(context, mode)).toBe(table);
        expect(Object.isFrozen(table)).toBe(true);
        expect(Object.isFrozen(table.keys)).toBe(true);
        expect(Object.isFrozen(table.silent)).toBe(true);
        for (const action of Object.values(table.keys)) expect(Object.isFrozen(action)).toBe(true);
        expect(Object.isFrozen(keypad.resolve(context, mode, '1'))).toBe(true);
      }
    }
    expect(Object.isFrozen(keypad)).toBe(true);
  });

  it('[T12] no key both acts and is silent, and the silent keys are listed in keypad order', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of MODES) {
        const { keys, silent } = keypad.table(context, mode);
        for (const key of silent) expect(Object.hasOwn(keys, key)).toBe(false);
        expect([...silent]).toEqual(DTMF_KEYS.filter((key) => silent.includes(key)));
      }
    }
  });

  it('[T12] a context, mode or key outside the types is refused with fixed words that do not repeat it', () => {
    const noTable = /^There is no key table for that context and mode\.$/;
    const noKey = /^That is not a keypad key\.$/;
    expect(() => keypad.table('hallway' as KeypadContext, null)).toThrow(noTable);
    expect(() => keypad.table('toString' as KeypadContext, 'staffed')).toThrow(noTable);
    expect(() => keypad.table('linked', 'kiosk' as CallMode)).toThrow(noTable);
    expect(() => keypad.resolve('hallway' as KeypadContext, 'staffed', '1')).toThrow(noTable);
    expect(() => keypad.resolve('linked', 'staffed', 'A' as DtmfKey)).toThrow(noKey);
    expect(() => keypad.resolve('linked', 'staffed', 'toString' as DtmfKey)).toThrow(noKey);
    expect(() => keypad.table('hallway' as KeypadContext, null)).toThrow(RangeError);
    expect(() => keypad.resolve('linked', 'staffed', 'A' as DtmfKey)).toThrow(RangeError);
  });
});
