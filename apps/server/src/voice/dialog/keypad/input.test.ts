import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { loadConfig, type TimingConfig } from '../../../config/index.js';
import { createInputModes, type DigitInput } from '../../session/turns/input-modes.js';
import type { CollectedDigits } from '../../session/types.js';
import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import { KEYPAD_CONTEXTS, type KeyActionKind, type KeypadContext } from '../types.js';
import {
  GUIDED_QUANTITY_ENTRY,
  contextInputs,
  keypad,
  pairingCodeEntry,
  type ContextInput,
} from './index.js';

/*
 * The input mode and digit entry of each context, and what they do when the call's own input modes
 * are set from them.
 */

const DIGITS: readonly DtmfKey[] = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

/** The timings of the default configuration. */
function defaultTiming(): TimingConfig {
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected the default configuration');
  return loaded.config.timing;
}

interface Entered {
  readonly input: DigitInput;
  readonly scheduler: FakeScheduler;
  readonly entries: CollectedDigits[];
  /** Offers each key in turn: true for each key a digit entry took. */
  readonly press: (keys: string) => boolean[];
}

/** The call's input modes, set as a context's input says. */
function enter(contextInput: ContextInput): Entered {
  const scheduler = createFakeScheduler(1_000_000);
  const entries: CollectedDigits[] = [];
  const input = createInputModes({ scheduler, completed: (entry) => entries.push(entry) });
  if (contextInput.kind === 'collect') input.collect(contextInput.collection);
  else input.setMode(contextInput.mode);
  return {
    input,
    scheduler,
    entries,
    press: (keys) => [...keys].map((key) => input.offer(key as DtmfKey)),
  };
}

describe('[T12] the input of each context', () => {
  it('[T01] before a mode is chosen and until pairing completes, no context takes speech, so none of it reaches the model', () => {
    const inputs = contextInputs(defaultTiming());
    const expected: Readonly<Partial<Record<KeypadContext, string>>> = {
      welcome: 'menu',
      pairingCode: 'codeDigits',
      pairingReadback: 'menu',
      pairingWait: 'menu',
    };
    for (const [context, mode] of Object.entries(expected)) {
      expect(enter(inputs[context as KeypadContext]).input.mode(), context).toBe(mode);
    }
  });

  it('[T01] the pairing code entry is exactly six digits, and by default a partial code is kept 10 seconds without a digit', () => {
    const timing = defaultTiming();
    expect(timing.codeEntryIdleMs).toBe(10_000);
    const entry = { mode: 'codeDigits', length: 6, idleClearMs: 10_000 };
    expect(pairingCodeEntry(timing)).toEqual(entry);
    expect(contextInputs(timing).pairingCode).toEqual({ kind: 'collect', collection: entry });
  });

  it('[T01] the code entry keeps a partial code for the configured time', () => {
    const timing = { codeEntryIdleMs: 25_000 };
    const entry = { mode: 'codeDigits', length: 6, idleClearMs: 25_000 };
    expect(pairingCodeEntry(timing)).toEqual(entry);
    expect(contextInputs(timing).pairingCode).toEqual({ kind: 'collect', collection: entry });
  });

  it('[T01] during code entry every digit is the entry’s, never a hotkey, 3 and 7 included; # alone is left to the call flow and changes no digit; the sixth digit submits the code', () => {
    const call = enter(contextInputs(defaultTiming()).pairingCode);
    expect(call.press('37#012')).toEqual([true, true, false, true, true, true]);
    expect(call.entries).toEqual([]);
    expect(call.press('9')).toEqual([true]);
    expect(call.entries).toEqual([{ mode: 'codeDigits', digits: '370129' }]);
  });

  it('[T01] * clears the code typed so far, and nothing is submitted until six digits follow it', () => {
    const call = enter(contextInputs(defaultTiming()).pairingCode);
    call.press('1234*');
    call.press('56789');
    expect(call.entries).toEqual([]);
    call.press('0');
    expect(call.entries).toEqual([{ mode: 'codeDigits', digits: '567890' }]);
  });

  it('[T01] a partial code is cleared 10 seconds after the last digit, and not before; the clear submits nothing', () => {
    const timing = defaultTiming();
    const call = enter(contextInputs(timing).pairingCode);
    call.press('123');
    call.scheduler.advanceBy(timing.codeEntryIdleMs - 1);
    call.press('456');
    expect(call.entries).toEqual([{ mode: 'codeDigits', digits: '123456' }]);

    call.press('12');
    call.scheduler.advanceBy(timing.codeEntryIdleMs);
    call.press('3456');
    expect(call.entries).toHaveLength(1);
    call.press('78');
    expect(call.entries).toEqual([
      { mode: 'codeDigits', digits: '123456' },
      { mode: 'codeDigits', digits: '345678' },
    ]);
  });

  it('[T12] the linked call takes speech; the guided item list and action menu are menus', () => {
    const inputs = contextInputs(defaultTiming());
    expect(inputs.linked).toEqual({ kind: 'mode', mode: 'conversation' });
    expect(inputs.guidedItems).toEqual({ kind: 'mode', mode: 'menu' });
    expect(inputs.guidedAction).toEqual({ kind: 'mode', mode: 'menu' });
  });

  it('[T12] the guided quantity entry ends with #, and a valid quantity has at most two digits', () => {
    expect(GUIDED_QUANTITY_ENTRY).toEqual({ mode: 'quantityDigits', maxDigits: 2 });
    expect(contextInputs(defaultTiming()).guidedQuantity).toEqual({
      kind: 'collect',
      collection: GUIDED_QUANTITY_ENTRY,
    });
  });

  it('[T12] during quantity entry neither 3 nor 5 of 35 is a hotkey and # completes it; 0#, 100# and # alone are handed over whole for the guided menu to decide', () => {
    const call = enter(contextInputs(defaultTiming()).guidedQuantity);
    expect(call.press('35#')).toEqual([true, true, true]);
    call.press('0#');
    call.press('100#');
    call.press('#');
    expect(call.entries).toEqual([
      { mode: 'quantityDigits', digits: '35' },
      { mode: 'quantityDigits', digits: '0' },
      { mode: 'quantityDigits', digits: '100' },
      { mode: 'quantityDigits', digits: '' },
    ]);
  });

  it('[T06] both confirmation contexts take speech, so speech over a readback can be heard as a new request', () => {
    const inputs = contextInputs(defaultTiming());
    expect(inputs.draftConfirmation).toEqual({ kind: 'mode', mode: 'conversation' });
    expect(inputs.withdrawalConfirmation).toEqual({ kind: 'mode', mode: 'conversation' });
  });

  it('[T12] every context has exactly one input, as frozen data', () => {
    const timing = defaultTiming();
    const inputs = contextInputs(timing);
    expect(Object.keys(inputs).sort()).toEqual([...KEYPAD_CONTEXTS].sort());
    expect(Object.isFrozen(inputs)).toBe(true);
    for (const context of KEYPAD_CONTEXTS) {
      const input = inputs[context];
      expect(Object.isFrozen(input), context).toBe(true);
      if (input.kind === 'collect') expect(Object.isFrozen(input.collection), context).toBe(true);
    }
    expect(Object.isFrozen(GUIDED_QUANTITY_ENTRY)).toBe(true);
    expect(Object.isFrozen(pairingCodeEntry(timing))).toBe(true);
  });

  it('[T12] the inputs and the key tables agree: entry keys appear only where an entry collects them, and there every digit is the entry’s', () => {
    const inputs = contextInputs(defaultTiming());
    const entryActions: ReadonlySet<KeyActionKind> = new Set([
      'codeDigit',
      'clearCode',
      'quantityDigit',
      'endQuantity',
    ]);
    const digitAction = { codeDigits: 'codeDigit', quantityDigits: 'quantityDigit' } as const;
    for (const context of KEYPAD_CONTEXTS) {
      const { keys } = keypad.table(context, 'staffed');
      const input = inputs[context];
      if (input.kind === 'collect') {
        const expected = digitAction[input.collection.mode];
        for (const digit of DIGITS) expect(keys[digit]?.kind, context).toBe(expected);
      } else {
        const entryKeys = DTMF_KEYS.filter((key) => {
          const kind = keys[key]?.kind;
          return kind !== undefined && entryActions.has(kind);
        });
        expect(entryKeys, context).toEqual([]);
      }
    }
  });
});
