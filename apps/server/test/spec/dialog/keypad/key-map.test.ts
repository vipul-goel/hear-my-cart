import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { keypad } from '../../../../src/voice/dialog/keypad/index.js';
import { callCommand, saysStop } from '../../../../src/voice/dialog/spoken/index.js';
import {
  KEYPAD_CONTEXTS,
  NO_ACTION_PROMPT_INTERVAL_MS,
  type CallMode,
  type KeyAction,
  type KeyResolution,
  type KeypadContext,
} from '../../../../src/voice/dialog/types.js';
import { DTMF_KEYS, type DtmfKey } from '../../../../src/voice/twilio/types.js';

/*
 * The key tables against the key map of docs/FEATURES.md, section 6.2, read from the document
 * itself, so that the documentation stays checked against the tables. Each row of the map is
 * checked through the one lookup the call uses, in the keypad contexts the row maps to: the
 * mapping of rows to contexts is the one the keypad contexts are documented with. The welcome is
 * asked with no mode, every other context with each mode.
 */

const FEATURES_PATH = fileURLToPath(new URL('../../../../../../docs/FEATURES.md', import.meta.url));

/** The text of section 6.2 of the features document. */
function keyMapSection(): string {
  const text = readFileSync(FEATURES_PATH, 'utf8');
  const start = text.indexOf('### 6.2 Key map');
  if (start === -1) throw new Error('docs/FEATURES.md has no section "6.2 Key map".');
  const end = text.indexOf('\n### ', start + 1);
  return end === -1 ? text.slice(start) : text.slice(start, end);
}

interface KeyMapRow {
  readonly context: string;
  readonly key: string;
  readonly action: string;
}

/** The tables of the section, each as its header cells and its rows, in document order. */
function tablesOf(
  section: string,
): readonly { readonly columns: string; readonly body: string[][] }[] {
  const cells = (line: string): string[] =>
    line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
  const blocks: string[][] = [];
  let open = false;
  for (const line of section.split('\n')) {
    const isRow = line.trim().startsWith('|');
    if (isRow && !open) blocks.push([]);
    if (isRow) blocks.at(-1)?.push(line);
    open = isRow;
  }
  return blocks.map(([header = '', , ...body]) => ({
    columns: cells(header).join(' / '),
    body: body.map(cells),
  }));
}

const SECTION = keyMapSection();
const [KEY_TABLE, SENTENCE_TABLE, ...OTHER_TABLES] = tablesOf(SECTION);

/** The rows of the key map table, in document order. */
const ROWS: readonly KeyMapRow[] = (KEY_TABLE?.body ?? []).map(
  ([context = '', key = '', action = '']) => ({ context, key, action }),
);

/** The sentences the call takes without the language model, by the first cell of their row. */
const SENTENCES: ReadonlyMap<string, readonly (readonly [string, string])[]> = new Map([
  [
    '“Help”, “What can I say?”',
    [
      ['Help', 'help'],
      ['What can I say?', 'help'],
    ],
  ],
  ['“Which keys”', [['Which keys', 'keys']]],
  ['“Repeat”', [['Repeat', 'repeat']]],
  [
    '“The status”, “What is the status of my request?”',
    [
      ['The status', 'status'],
      ['What is the status of my request?', 'status'],
    ],
  ],
  ['“Stop listening”', [['Stop listening', 'stopListening']]],
  [
    '“Only totals”, “just the total”',
    [
      ['Only totals', 'readTotals'],
      ['just the total', 'readTotals'],
    ],
  ],
  [
    '“Stop reading”, “be quiet”',
    [
      ['Stop reading', 'readNothing'],
      ['be quiet', 'readNothing'],
    ],
  ],
  [
    '“Read every item”, “keep reading”',
    [
      ['Read every item', 'readItems'],
      ['keep reading', 'readItems'],
    ],
  ],
  ['“What did I miss?”', [['What did I miss?', 'whatIsLeft']]],
  [
    "“Stop”, “that's enough”",
    [
      ['Stop', 'stop'],
      ["that's enough", 'stop'],
    ],
  ],
]);

/**
 * What the call takes a sentence for: one of its commands, or `stop`, which is none of them, since it
 * only ends the line that is being said, and is a no while a question waits.
 */
function understood(said: string): string | null {
  return callCommand(said) ?? (saysStop(said) ? 'stop' : null);
}

const rowKey = (row: Pick<KeyMapRow, 'context' | 'key'>): string => `${row.context} | ${row.key}`;

const BOTH_MODES: readonly CallMode[] = ['solo', 'staffed'];
const DIGITS: readonly DtmfKey[] = DTMF_KEYS.filter((key) => /^\d$/.test(key));
const CONFIRMATIONS: readonly KeypadContext[] = ['draftConfirmation', 'withdrawalConfirmation'];

const act = (action: KeyAction): KeyResolution => ({ kind: 'action', action });
const NO_ACTION: KeyResolution = { kind: 'noAction' };
const SILENT: KeyResolution = { kind: 'silent' };

function except(keys: readonly DtmfKey[], ...left: readonly DtmfKey[]): DtmfKey[] {
  return keys.filter((key) => !left.includes(key));
}

/** The modes a context is asked with: the welcome comes before any mode is chosen. */
function modesOf(context: KeypadContext): readonly (CallMode | null)[] {
  return context === 'welcome' ? [null] : BOTH_MODES;
}

interface KeyExpectation {
  readonly keys: readonly DtmfKey[];
  readonly expected: KeyResolution;
}

interface RowCheck {
  /** The T items of the test specification that the row belongs to. */
  readonly ids: string;
  readonly contexts: readonly KeypadContext[];
  readonly modes: readonly (CallMode | null)[];
  readonly expect: readonly KeyExpectation[];
}

function row(
  ids: string,
  contexts: readonly KeypadContext[],
  modes: readonly (CallMode | null)[],
  ...expectations: readonly KeyExpectation[]
): RowCheck {
  return { ids, contexts, modes, expect: expectations };
}

function keys(list: readonly DtmfKey[], expected: KeyResolution): KeyExpectation {
  return { keys: list, expected };
}

const PAIRING = '[T01] [T12]';
const CALL = '[T12]';
const CONSENT = '[T06] [T12]';

/** Pairing exists only on a staffed checkout, which the welcome's 2 starts; a solo demo has none. */
const PAIRING_MODES: readonly CallMode[] = ['staffed'];

/** What each row of the key map means for the key tables, by its context and key cells. */
const ROW_CHECKS: ReadonlyMap<string, RowCheck> = new Map<string, RowCheck>([
  [
    'Welcome | 1',
    row(PAIRING, ['welcome'], [null], keys(['1'], act({ kind: 'chooseMode', mode: 'solo' }))),
  ],
  [
    'Welcome | 2',
    row(PAIRING, ['welcome'], [null], keys(['2'], act({ kind: 'chooseMode', mode: 'staffed' }))),
  ],
  ['Welcome | 0', row(PAIRING, ['welcome'], [null], keys(['0'], act({ kind: 'repeatChoices' })))],
  [
    'Welcome | any other key',
    row(PAIRING, ['welcome'], [null], keys(except(DTMF_KEYS, '0', '1', '2'), NO_ACTION)),
  ],
  [
    'Pairing code | 0–9',
    row(PAIRING, ['pairingCode'], PAIRING_MODES, keys(DIGITS, act({ kind: 'codeDigit' }))),
  ],
  [
    'Pairing code | `*`',
    row(PAIRING, ['pairingCode'], PAIRING_MODES, keys(['*'], act({ kind: 'clearCode' }))),
  ],
  ['Pairing code | `#`', row(PAIRING, ['pairingCode'], PAIRING_MODES, keys(['#'], NO_ACTION))],
  [
    'Pairing readback | 1',
    row(PAIRING, ['pairingReadback'], PAIRING_MODES, keys(['1'], act({ kind: 'connect' }))),
  ],
  [
    'Pairing readback | 2',
    row(PAIRING, ['pairingReadback'], PAIRING_MODES, keys(['2'], act({ kind: 'reject' }))),
  ],
  ['Linked call | 0', row(CALL, ['linked'], BOTH_MODES, keys(['0'], act({ kind: 'help' })))],
  ['Linked call | 3', row(CALL, ['linked'], BOTH_MODES, keys(['3'], act({ kind: 'total' })))],
  [
    'Linked call | 4',
    row(CALL, ['linked'], BOTH_MODES, keys(['4'], act({ kind: 'latestChanges' }))),
  ],
  ['Linked call | 5', row(CALL, ['linked'], BOTH_MODES, keys(['5'], act({ kind: 'discounts' })))],
  [
    'Linked call | 6',
    row(CALL, ['linked'], BOTH_MODES, keys(['6'], act({ kind: 'requestStatus' }))),
  ],
  ['Linked call | 7', row(CALL, ['linked'], BOTH_MODES, keys(['7'], act({ kind: 'repeat' })))],
  ['Linked call | `*`', row(CALL, ['linked'], BOTH_MODES, keys(['*'], act({ kind: 'pause' })))],
  [
    'Linked call | `#`',
    row(CALL, ['linked'], BOTH_MODES, keys(['#'], act({ kind: 'guidedMenu' }))),
  ],
  [
    'Guided request: item list | 1',
    row(CALL, ['guidedItems'], BOTH_MODES, keys(['1'], act({ kind: 'chooseItem' }))),
  ],
  [
    'Guided request: item list | 2',
    row(CALL, ['guidedItems'], BOTH_MODES, keys(['2'], act({ kind: 'nextItem' }))),
  ],
  [
    'Guided request: item list | 0',
    row(CALL, ['guidedItems'], BOTH_MODES, keys(['0'], act({ kind: 'back' }))),
  ],
  [
    'Guided request: action | 1',
    row(
      CALL,
      ['guidedAction'],
      BOTH_MODES,
      keys(['1'], act({ kind: 'chooseAction', action: 'quantity' })),
    ),
  ],
  [
    'Guided request: action | 2',
    row(
      CALL,
      ['guidedAction'],
      BOTH_MODES,
      keys(['2'], act({ kind: 'chooseAction', action: 'remove' })),
    ),
  ],
  [
    'Guided request: action | 3',
    row(
      CALL,
      ['guidedAction'],
      BOTH_MODES,
      keys(['3'], act({ kind: 'chooseAction', action: 'priceReview' })),
    ),
  ],
  [
    'Guided request: action | 4',
    row(
      CALL,
      ['guidedAction'],
      BOTH_MODES,
      keys(['4'], act({ kind: 'chooseAction', action: 'discountReview' })),
    ),
  ],
  [
    'Guided request: quantity | digits then `#`',
    row(
      CALL,
      ['guidedQuantity'],
      BOTH_MODES,
      keys(DIGITS, act({ kind: 'quantityDigit' })),
      keys(['#'], act({ kind: 'endQuantity' })),
    ),
  ],
  [
    'Readback complete | 1',
    row(CONSENT, ['draftConfirmation'], BOTH_MODES, keys(['1'], act({ kind: 'send' }))),
  ],
  [
    'Readback complete | 2',
    row(CONSENT, ['draftConfirmation'], BOTH_MODES, keys(['2'], act({ kind: 'cancel' }))),
  ],
  [
    'Readback complete | 7',
    row(CONSENT, ['draftConfirmation'], BOTH_MODES, keys(['7'], act({ kind: 'repeatReadback' }))),
  ],
  [
    'Confirmation pending | any other digit',
    row(CONSENT, CONFIRMATIONS, BOTH_MODES, keys(except(DIGITS, '1', '2', '7'), SILENT)),
  ],
  [
    'Open request | 6',
    row(CALL, ['linked'], BOTH_MODES, keys(['6'], act({ kind: 'requestStatus' }))),
  ],
  [
    'Withdraw offer complete | 1 (fresh)',
    row(CONSENT, ['withdrawalConfirmation'], BOTH_MODES, keys(['1'], act({ kind: 'withdraw' }))),
  ],
  [
    'Withdraw offer complete | 2',
    row(CONSENT, ['withdrawalConfirmation'], BOTH_MODES, keys(['2'], act({ kind: 'keepRequest' }))),
  ],
  [
    'Solo only | 9',
    row(CALL, ['linked'], ['solo'], keys(['9'], act({ kind: 'soloSignal', signal: 'advance' }))),
  ],
  [
    'Solo only | 8',
    row(
      CALL,
      ['linked'],
      ['solo'],
      keys(['8'], act({ kind: 'soloSignal', signal: 'reviewTotal' })),
    ),
  ],
  ['Staffed | 8, 9', row(CALL, ['linked'], ['staffed'], keys(['8', '9'], SILENT))],
]);

/** Fails unless every key gives the expected resolution in every context and mode of the check. */
function expectRow(check: RowCheck): void {
  for (const context of check.contexts) {
    for (const mode of check.modes) {
      for (const part of check.expect) {
        for (const key of part.keys) {
          expect(
            keypad.resolve(context, mode, key),
            `${context}, ${String(mode)}, key ${key}`,
          ).toEqual(part.expected);
        }
      }
    }
  }
}

/** One test per row of the key map, named by the row and the T items it belongs to. */
const ROW_CASES: readonly (readonly [string, KeyMapRow])[] = ROWS.map((keyRow) => [
  `${ROW_CHECKS.get(rowKey(keyRow))?.ids ?? CALL} key map: ${keyRow.context}, key ${keyRow.key}: ${keyRow.action}`,
  keyRow,
]);

describe('[T12] the key tables hold every row of the key map in docs/FEATURES.md', () => {
  it('[T12] the section has the key map and the table of sentences, with the columns this test reads, and no other table', () => {
    expect(KEY_TABLE?.columns).toBe('Context / Key / Action');
    expect(SENTENCE_TABLE?.columns).toBe(
      'The caller says / What the call does / While a request or an offer waits',
    );
    expect(OTHER_TABLES).toEqual([]);
  });

  it('[T12] every sentence of the table is on the closed list of the call, with the command its row names', () => {
    const documented = (SENTENCE_TABLE?.body ?? []).map(([said = '']) => said);
    expect(documented).toEqual([...SENTENCES.keys()]);
    for (const [said, command] of [...SENTENCES.values()].flat()) {
      expect(understood(said), said).toBe(command);
    }
  });

  it('[T12] the key map has rows, and this test checks exactly those rows', () => {
    const documented = ROWS.map(rowKey);
    expect(documented.length).toBeGreaterThan(0);
    expect(
      documented.filter((key) => !ROW_CHECKS.has(key)),
      'rows of the key map that this test does not check',
    ).toEqual([]);
    expect(
      [...ROW_CHECKS.keys()].filter((key) => !documented.includes(key)),
      'checks for rows that the key map no longer has',
    ).toEqual([]);
  });

  it.each(ROW_CASES)('%s', (_name, keyRow) => {
    const check = ROW_CHECKS.get(rowKey(keyRow));
    if (check === undefined) throw new Error(`No check for the key map row "${rowKey(keyRow)}".`);
    expectRow(check);
  });
});

describe('[T12] keys with no action', () => {
  it('[T12] 8 and 9 on a staffed linked call do nothing and say nothing; in solo they are the solo signals', () => {
    expect(keypad.resolve('linked', 'staffed', '9')).toEqual(SILENT);
    expect(keypad.resolve('linked', 'staffed', '8')).toEqual(SILENT);
    expect(keypad.resolve('linked', 'solo', '9')).toEqual(
      act({ kind: 'soloSignal', signal: 'advance' }),
    );
    expect(keypad.resolve('linked', 'solo', '8')).toEqual(
      act({ kind: 'soloSignal', signal: 'reviewTotal' }),
    );
  });

  it('[T12] on a linked call 1 and 2 have no action and get the fixed prompt: the normal 1 never sends or withdraws', () => {
    for (const mode of BOTH_MODES) {
      expect(keypad.resolve('linked', mode, '1'), mode).toEqual(NO_ACTION);
      expect(keypad.resolve('linked', mode, '2'), mode).toEqual(NO_ACTION);
    }
  });

  it('[T01] [T12] at the welcome every key but 0, 1 and 2 gets the fixed prompt for a key with no action', () => {
    for (const key of except(DTMF_KEYS, '0', '1', '2')) {
      expect(keypad.resolve('welcome', null, key), `key ${key}`).toEqual(NO_ACTION);
    }
  });

  it('[T01] [T12] while the cashier has not yet accepted the caller, no key acts', () => {
    for (const mode of BOTH_MODES) {
      for (const key of DTMF_KEYS) {
        expect(keypad.resolve('pairingWait', mode, key).kind, `${mode}, key ${key}`).not.toBe(
          'action',
        );
      }
    }
  });

  it('[T12] the fixed prompt for a key with no action is given at most once in 10 seconds', () => {
    const stated = /at most once in (\d+) seconds/.exec(SECTION);
    expect(stated, 'the key map states how often the fixed prompt is given').not.toBeNull();
    expect(Number(stated?.[1]) * 1000).toBe(NO_ACTION_PROMPT_INTERVAL_MS);
    expect(NO_ACTION_PROMPT_INTERVAL_MS).toBe(10_000);
  });
});

describe('[T06] keys while a confirmation is pending', () => {
  it('[T06] [T12] in both confirmation contexts every digit other than 1, 2 and 7 does nothing and says nothing', () => {
    for (const context of CONFIRMATIONS) {
      for (const mode of BOTH_MODES) {
        for (const key of except(DIGITS, '1', '2', '7')) {
          expect(keypad.resolve(context, mode, key), `${context}, ${mode}, key ${key}`).toEqual(
            SILENT,
          );
        }
      }
    }
  });

  it('[T06] [T12] at a readback 1 sends, 2 cancels and 7 reads it again; at a withdraw offer 1 withdraws, 2 keeps the request and 7 reads the offer again', () => {
    for (const mode of BOTH_MODES) {
      expect(keypad.resolve('draftConfirmation', mode, '1')).toEqual(act({ kind: 'send' }));
      expect(keypad.resolve('draftConfirmation', mode, '2')).toEqual(act({ kind: 'cancel' }));
      expect(keypad.resolve('draftConfirmation', mode, '7')).toEqual(
        act({ kind: 'repeatReadback' }),
      );
      expect(keypad.resolve('withdrawalConfirmation', mode, '1')).toEqual(
        act({ kind: 'withdraw' }),
      );
      expect(keypad.resolve('withdrawalConfirmation', mode, '2')).toEqual(
        act({ kind: 'keepRequest' }),
      );
      expect(keypad.resolve('withdrawalConfirmation', mode, '7')).toEqual(
        act({ kind: 'repeatReadback' }),
      );
    }
  });

  it('[T06] [T12] the pause key still pauses while a confirmation is pending, so that pausing can end an unsent draft', () => {
    for (const context of CONFIRMATIONS) {
      for (const mode of BOTH_MODES) {
        expect(keypad.resolve(context, mode, '*'), `${context}, ${mode}`).toEqual(
          act({ kind: 'pause' }),
        );
      }
    }
  });
});

describe('[T12] the tables and the lookup agree', () => {
  it('[T12] each table names its context and mode, and resolve gives the table answer for every key', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of modesOf(context)) {
        const table = keypad.table(context, mode);
        expect(table.context).toBe(context);
        expect(table.mode).toBe(mode);
        for (const key of DTMF_KEYS) {
          const action = table.keys[key];
          const silent = table.silent.includes(key);
          const where = `${context}, ${String(mode)}, key ${key}`;
          expect(action !== undefined && silent, `${where} both acts and is silent`).toBe(false);
          const expected = action !== undefined ? act(action) : silent ? SILENT : NO_ACTION;
          expect(keypad.resolve(context, mode, key), where).toEqual(expected);
        }
      }
    }
  });
});
