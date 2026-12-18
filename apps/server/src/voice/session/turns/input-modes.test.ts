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

  it('[T12] the digits of a code are collected before any key is a hotkey, # is not taken, and the code completes on its last digit', () => {
    const { input, entries } = fixture();
    input.collect({ mode: 'codeDigits', length: 6 });
    // 3 and 7 would be hotkeys in a linked call; here they belong to the entry. # does not: it is
    // left to the flow.
    expect(press(input, '37#012')).toEqual([true, true, false, true, true, true]);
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

  it('[T12] a partial code is cleared after the idle time without a digit', () => {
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

/** The idle time of the code entry in these tests, as configured by default. */
const IDLE_CLEAR_MS = 10_000;

interface ClearingFixture extends Fixture {
  /** How many times an idle clear has been told so far. */
  readonly clears: () => number;
  /** Runs inside each report of an idle clear, when set. */
  onClear: ((input: DigitInput) => void) | null;
}

/** Input modes whose owner is told of each idle clear. */
function clearingFixture(): ClearingFixture {
  const scheduler = createFakeScheduler(1_000_000);
  const entries: CollectedDigits[] = [];
  let clears = 0;
  const f: ClearingFixture = {
    input: createInputModes({
      scheduler,
      completed: (entry) => entries.push(entry),
      idleCleared: () => {
        clears += 1;
        f.onClear?.(f.input);
      },
    }),
    scheduler,
    entries,
    clears: () => clears,
    onClear: null,
  };
  return f;
}

const SIX_DIGIT_CODE: DigitCollection = {
  mode: 'codeDigits',
  length: 6,
  idleClearMs: IDLE_CLEAR_MS,
};

describe('[F01] input modes: telling the owner that a partial code was cleared', () => {
  it.each([1, 2, 3, 4, 5])(
    '[F01] a partial code of %i digits left without another digit is told once, the idle time after the last digit and not 1 ms before; the entry then starts again from no digits',
    (count) => {
      const { input, scheduler, entries, clears } = clearingFixture();
      input.collect(SIX_DIGIT_CODE);
      press(input, '481516'.slice(0, count));
      scheduler.advanceBy(IDLE_CLEAR_MS - 1);
      expect(clears()).toBe(0);
      scheduler.advanceBy(1);
      expect(clears()).toBe(1);
      scheduler.advanceBy(IDLE_CLEAR_MS * 6);
      expect(clears()).toBe(1);
      expect(scheduler.pendingCount()).toBe(0);
      // A later full code is handed over whole, with none of the cleared digits.
      press(input, '237419');
      expect(entries).toEqual([{ mode: 'codeDigits', digits: '237419' }]);
      expect(clears()).toBe(1);
      expect(input.mode()).toBe('codeDigits');
    },
  );

  it('[F01] each digit restarts the idle time, so a code typed slowly but within it is never cleared', () => {
    const { input, scheduler, entries, clears } = clearingFixture();
    input.collect(SIX_DIGIT_CODE);
    for (const key of '48151') {
      press(input, key);
      scheduler.advanceBy(IDLE_CLEAR_MS - 1);
    }
    expect(clears()).toBe(0);
    press(input, '6');
    scheduler.advanceBy(IDLE_CLEAR_MS * 2);
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '481516' }]);
    expect(clears()).toBe(0);
  });

  it('[F01] the clear is told after the digits were emptied: keys pressed from it start a new code with an idle timer of its own', () => {
    const f = clearingFixture();
    f.input.collect(SIX_DIGIT_CODE);
    press(f.input, '481');
    let offered: boolean[] = [];
    f.onClear = (input) => {
      f.onClear = null;
      offered = press(input, '23741');
    };
    f.scheduler.advanceBy(IDLE_CLEAR_MS);
    expect(f.clears()).toBe(1);
    expect(offered).toEqual([true, true, true, true, true]);
    // Five new digits make no code: had the three cleared ones been kept, a code would be done.
    expect(f.entries).toEqual([]);
    // The keys pressed from the report started an idle timer that the entry still holds.
    expect(f.scheduler.pendingCount()).toBe(1);
    press(f.input, '9');
    expect(f.entries).toEqual([{ mode: 'codeDigits', digits: '237419' }]);
    expect(f.scheduler.pendingCount()).toBe(0);
  });

  it('[F01] each idle clear is told once: a second partial code left without another digit is told again', () => {
    const { input, scheduler, clears } = clearingFixture();
    input.collect(SIX_DIGIT_CODE);
    press(input, '48');
    scheduler.advanceBy(IDLE_CLEAR_MS);
    press(input, '1516');
    scheduler.advanceBy(IDLE_CLEAR_MS - 1);
    expect(clears()).toBe(1);
    scheduler.advanceBy(1);
    expect(clears()).toBe(2);
  });

  it('[F01] nothing is told for star, a completed code, hash alone, a quantity entry, a change of mode, a new collection, a code entry without an idle time, or after closing', () => {
    const { input, scheduler, entries, clears } = clearingFixture();
    const waitLong = (): void => {
      scheduler.advanceBy(IDLE_CLEAR_MS * 3);
    };

    // Star clears the digits at once; no idle clear follows.
    input.collect(SIX_DIGIT_CODE);
    press(input, '48*');
    waitLong();
    // A completed code.
    press(input, '481516');
    waitLong();
    // Hash alone adds no digit to a code entry.
    press(input, '#');
    waitLong();
    // A change of mode drops the partial code.
    press(input, '48');
    input.setMode('menu');
    waitLong();
    // A new collection drops it as well.
    input.collect(SIX_DIGIT_CODE);
    press(input, '48');
    input.collect(SIX_DIGIT_CODE);
    waitLong();
    // A quantity entry has no idle clear.
    input.collect({ mode: 'quantityDigits', maxDigits: 2 });
    press(input, '12');
    waitLong();
    // Nor has a code entry without an idle time.
    input.collect({ mode: 'codeDigits', length: 6 });
    press(input, '48');
    waitLong();
    // Closing drops the partial code and its idle timer.
    input.collect(SIX_DIGIT_CODE);
    press(input, '48');
    input.close();
    waitLong();

    expect(clears()).toBe(0);
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '481516' }]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F01] without an owner to tell, a partial code is still cleared after the idle time', () => {
    const scheduler = createFakeScheduler(1_000_000);
    const entries: CollectedDigits[] = [];
    const input = createInputModes({ scheduler, completed: (entry) => entries.push(entry) });
    input.collect(SIX_DIGIT_CODE);
    press(input, '481');
    scheduler.advanceBy(IDLE_CLEAR_MS);
    press(input, '237419');
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '237419' }]);
  });
});

/** When the `#` comes in the tests below: 5 s after the last digit. */
const HASH_AFTER_MS = 5_000;

/**
 * Three digits of a six-digit code, a `#` 5 s after the last of them, which the entry does not
 * take, and then the time up to 1 ms before the idle time after that last digit.
 */
function threeDigitsThenHash(): ClearingFixture {
  const f = clearingFixture();
  f.input.collect(SIX_DIGIT_CODE);
  press(f.input, '481');
  f.scheduler.advanceBy(HASH_AFTER_MS);
  expect(press(f.input, '#')).toEqual([false]);
  f.scheduler.advanceBy(IDLE_CLEAR_MS - HASH_AFTER_MS - 1);
  return f;
}

describe('[F01] input modes: a # in a code entry is no digit', () => {
  it('[F01] a # during a partial code does not start the idle time again: nothing is told 9 999 ms after the last digit, and at 10 000 ms the code is cleared and told once', () => {
    const { input, scheduler, entries, clears } = threeDigitsThenHash();
    expect(clears()).toBe(0);
    expect(scheduler.pendingCount()).toBe(1);
    scheduler.advanceBy(1);
    expect(clears()).toBe(1);
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(IDLE_CLEAR_MS * 3);
    expect(clears()).toBe(1);
    // The three digits were cleared: the next six digits are the whole code.
    press(input, '237419');
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '237419' }]);
    expect(clears()).toBe(1);
  });

  it('[F01] a # during a partial code adds nothing and clears nothing: 9 999 ms after the last digit the three digits are still held, and three more complete the code', () => {
    const { input, scheduler, entries, clears } = threeDigitsThenHash();
    press(input, '516');
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '481516' }]);
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(IDLE_CLEAR_MS * 3);
    expect(clears()).toBe(0);
  });

  it('[F01] a # every 9 s does not keep a partial code: it is cleared and told once, the idle time after its last digit', () => {
    const { input, scheduler, entries, clears } = clearingFixture();
    input.collect(SIX_DIGIT_CODE);
    press(input, '481');
    scheduler.advanceBy(9_000);
    press(input, '#');
    scheduler.advanceBy(IDLE_CLEAR_MS - 9_000 - 1);
    expect(clears()).toBe(0);
    scheduler.advanceBy(1);
    expect(clears()).toBe(1);
    for (let count = 0; count < 4; count += 1) {
      scheduler.advanceBy(9_000);
      expect(press(input, '#')).toEqual([false]);
    }
    expect(scheduler.pendingCount()).toBe(0);
    expect(clears()).toBe(1);
    // Nothing of the cleared code is left: three new digits make no code.
    press(input, '516');
    expect(entries).toEqual([]);
  });

  it('[F01] a # with no digits held is not taken either and changes nothing: no idle time starts, nothing is told and no digit is added', () => {
    const { input, scheduler, entries, clears } = clearingFixture();
    input.collect(SIX_DIGIT_CODE);
    expect(press(input, '##')).toEqual([false, false]);
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(IDLE_CLEAR_MS * 3);
    // After a star and after an idle clear as well.
    press(input, '48*#');
    expect(scheduler.pendingCount()).toBe(0);
    press(input, '48');
    scheduler.advanceBy(IDLE_CLEAR_MS);
    expect(clears()).toBe(1);
    press(input, '#');
    expect(scheduler.pendingCount()).toBe(0);
    scheduler.advanceBy(IDLE_CLEAR_MS * 3);
    expect(clears()).toBe(1);
    press(input, '481516');
    expect(entries).toEqual([{ mode: 'codeDigits', digits: '481516' }]);
    expect(input.mode()).toBe('codeDigits');
  });
});
