import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import type { CollectedDigits, DigitCollection } from '../types.js';
import { MAX_QUANTITY_ENTRY_DIGITS, createInputModes, type DigitInput } from './input-modes.js';

interface Fixture {
  readonly input: DigitInput;
  readonly scheduler: FakeScheduler;
  readonly entries: CollectedDigits[];
}

function fixture(): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const entries: CollectedDigits[] = [];
  const input = createInputModes({ scheduler, completed: (entry) => entries.push(entry) });
  return { input, scheduler, entries };
}

function press(input: DigitInput, keys: string): boolean[] {
  return [...keys].map((key) => input.offer(key as DtmfKey));
}

describe('[T12] input modes', () => {
  it('[T12] starts in the menu, where no key belongs to a digit entry', () => {
    const { input } = fixture();
    expect(input.mode()).toBe('menu');
    const offered = DTMF_KEYS.map((key) => input.offer(key));
    expect(offered).toEqual(Array<boolean>(DTMF_KEYS.length).fill(false));
  });

  it('[T12] one mode at a time: setting a mode replaces the one before', () => {
    const { input } = fixture();
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    expect(input.mode()).toBe('quantityDigits');
    input.setMode('conversation');
    expect(input.mode()).toBe('conversation');
    expect(input.offer('3')).toBe(false);
    input.collect({ mode: 'codeDigits', length: 6 });
    expect(input.mode()).toBe('codeDigits');
    input.setMode('menu');
    expect(input.mode()).toBe('menu');
  });

  it('[T12] a code is collected before any key is a hotkey and completes on its last digit', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'codeDigits', length: 6 });
    // 3, 7 and # would be hotkeys in a linked call; here they all belong to the entry.
    expect(press(input, '37#012')).toEqual(Array<boolean>(6).fill(true));
    expect(entries).toEqual([]);
    expect(input.offer('9')).toBe(true);
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '370129' }]);
    expect(input.mode()).toBe('codeDigits');
  });

  it('[T12] star clears a partial code; the digits after it start a new code', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'codeDigits', length: 4 });
    press(input, '12*');
    press(input, '5678');
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '5678' }]);
  });

  it('[T12] a partial code is cleared after the idle time without a key', () => {
    const { input, entries, scheduler } = fixture();
    input.collect({ mode: 'codeDigits', length: 4, idleClearMs: 10_000 });
    press(input, '12');
    scheduler.advanceBy(9_999);
    press(input, '3');
    // The third digit restarted the idle time.
    scheduler.advanceBy(9_999);
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.advanceBy(1);
    expect(scheduler.pendingCount()).toBe(0);
    press(input, '4567');
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '4567' }]);
  });

  it('[T12] no idle timer runs without a partial code or without an idle time', () => {
    const { input, scheduler } = fixture();
    input.collect({ mode: 'codeDigits', length: 4, idleClearMs: 5_000 });
    input.offer('#');
    expect(scheduler.pendingCount()).toBe(0);
    input.collect({ mode: 'codeDigits', length: 4 });
    press(input, '12');
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[T12] completing, clearing or leaving a code stops its idle timer', () => {
    const { input, scheduler } = fixture();
    input.collect({ mode: 'codeDigits', length: 2, idleClearMs: 5_000 });
    press(input, '1');
    expect(scheduler.pendingCount()).toBe(1);
    press(input, '2');
    expect(scheduler.pendingCount()).toBe(0);
    press(input, '1*');
    expect(scheduler.pendingCount()).toBe(0);
    press(input, '1');
    input.setMode('menu');
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[T12] a quantity completes on hash; neither digit acts as a hotkey', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    expect(press(input, '35#')).toEqual([true, true, true]);
    expect(entries).toEqual([{ mode: 'quantityDigits', digits: '35' }]);
    expect(input.mode()).toBe('quantityDigits');
  });

  it('[T12] hash alone completes an empty quantity, and too many digits are kept for the flow to refuse', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    press(input, '#');
    press(input, '100#');
    press(input, '0#');
    expect(entries).toEqual([
      { mode: 'quantityDigits', digits: '' },
      { mode: 'quantityDigits', digits: '100' },
      { mode: 'quantityDigits', digits: '0' },
    ]);
  });

  it('[T12] star clears a partial quantity', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    press(input, '9*1#');
    expect(entries).toEqual([{ mode: 'quantityDigits', digits: '1' }]);
  });

  it('[T12] a quantity entry keeps a bounded number of digits', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    press(input, '7'.repeat(MAX_QUANTITY_ENTRY_DIGITS + 10) + '#');
    expect(entries[0]?.digits).toHaveLength(MAX_QUANTITY_ENTRY_DIGITS);
  });

  it('[T12] switching mode drops a partial entry', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    press(input, '4');
    input.setMode('menu');
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    press(input, '#');
    expect(entries).toEqual([{ mode: 'quantityDigits', digits: '' }]);
  });

  it('[T12] refuses a collection or a mode it cannot honour', () => {
    const { input } = fixture();
    const bad: unknown[] = [
      { mode: 'codeDigits', length: 0 },
      { mode: 'codeDigits', length: 1.5 },
      { mode: 'codeDigits', length: 6, idleClearMs: 0 },
      { mode: 'quantityDigits', maxDigits: 0 },
      { mode: 'menu' },
    ];
    for (const collection of bad) {
      expect(() => input.collect(collection as DigitCollection)).toThrow(RangeError);
    }
    expect(() => input.setMode('codeDigits' as 'menu')).toThrow(RangeError);
    expect(input.mode()).toBe('menu');
  });

  it('[T12] after closing, no key belongs to an entry and the idle timer is gone', () => {
    const { input, scheduler, entries } = fixture();
    input.collect({ mode: 'codeDigits', length: 2, idleClearMs: 5_000 });
    press(input, '1');
    input.close();
    expect(scheduler.pendingCount()).toBe(0);
    expect(input.offer('2')).toBe(false);
    input.collect({ mode: 'codeDigits', length: 1 });
    expect(input.offer('2')).toBe(false);
    expect(entries).toEqual([]);
  });
});
