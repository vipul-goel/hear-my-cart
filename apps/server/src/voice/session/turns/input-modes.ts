import type { InputMode } from '@hear-my-cart/contracts';
import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import type { DtmfKey } from '../../twilio/types.js';
import type { CollectedDigits, DigitCollection, InputModes } from '../types.js';

/** The input modes plus what the call session needs to drive them. */
export interface DigitInput extends InputModes {
  /**
   * Offers a key that neither the consent gate nor anything before it consumed. True when the digit
   * entry being collected took it. False when no entry is being collected, and for `#` in a code
   * entry, which is no key of that entry: the key is then the flow's.
   */
  offer(key: DtmfKey): boolean;
  /** Drops any partial entry, stops its timer and takes no key any more. */
  close(): void;
}

export interface InputModesDeps {
  readonly scheduler: Scheduler;
  /** Receives each completed entry. The entry in progress has already been reset. */
  readonly completed: (entry: CollectedDigits) => void;
  /**
   * Told once each time a partial code is cleared because no digit came within its idle time
   * (`idleClearMs`) after the last one, after the digits have been emptied. A `#` or a `*` is no
   * digit: `#` changes nothing, and `*` clears the entry itself, which is never told. Never told
   * for a change of mode, a new collection, a completed code or a quantity entry either, and never
   * once closed. It runs from the idle timer, so it must not throw.
   */
  readonly idleCleared?: () => void;
}

/**
 * The most digits a quantity entry keeps. Digits after that are dropped, so a held key cannot
 * grow an entry without bound; an entry this long is far above any quantity and is re-prompted.
 */
export const MAX_QUANTITY_ENTRY_DIGITS = 32;

/** The longest code a code entry may ask for. */
export const MAX_CODE_LENGTH = 32;

const FREE_MODES: readonly InputMode[] = ['menu', 'conversation'];

function isWholeNumberAtLeastOne(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

/** A checked, frozen copy of a collection, or a RangeError. */
function checkedCollection(collection: DigitCollection): DigitCollection {
  if (collection.mode === 'codeDigits') {
    const { length, idleClearMs } = collection;
    if (!isWholeNumberAtLeastOne(length) || length > MAX_CODE_LENGTH) {
      throw new RangeError('A code entry needs a length of at least one digit.');
    }
    if (idleClearMs !== undefined && !isWholeNumberAtLeastOne(idleClearMs)) {
      throw new RangeError('A code entry idle time must be a whole number of milliseconds.');
    }
    return Object.freeze(
      idleClearMs === undefined
        ? { mode: 'codeDigits', length }
        : { mode: 'codeDigits', length, idleClearMs },
    );
  }
  if ((collection.mode as string) === 'quantityDigits') {
    const { maxDigits } = collection;
    if (!isWholeNumberAtLeastOne(maxDigits)) {
      throw new RangeError('A quantity entry needs room for at least one digit.');
    }
    return Object.freeze({ mode: 'quantityDigits', maxDigits });
  }
  throw new RangeError('A digit collection is either a code or a quantity.');
}

/**
 * One input mode at a time. In `codeDigits` and `quantityDigits` the entry takes every digit, so no
 * digit of a code or a quantity is ever read as a hotkey:
 * - a code completes on its last digit; `*` clears the digits entered so far; `#` is not taken, so
 *   it goes to the flow, and it neither changes the digits nor starts their idle time again; a
 *   partial code is cleared when no digit came within `idleClearMs` after the last one, when that
 *   is given, and that clear alone is told to `idleCleared`;
 * - a quantity takes every key: it completes on `#`, with whatever digits were entered, none
 *   included; `*` clears the digits entered so far.
 * A completed entry goes to `completed` and a fresh entry of the same kind starts: the mode stays
 * as it is until the flow changes it.
 */
export function createInputModes(deps: InputModesDeps): DigitInput {
  let mode: InputMode = 'menu';
  let collection: DigitCollection | null = null;
  let digits = '';
  let idleTimer: TimerHandle | null = null;
  let closed = false;

  const stopIdleTimer = (): void => {
    idleTimer?.cancel();
    idleTimer = null;
  };

  const clearEntry = (): void => {
    stopIdleTimer();
    digits = '';
  };

  /**
   * Starts the idle clear again after a digit, while a partial code is held; no other key calls
   * it. When it runs, the digits are emptied first and only then is the clear told, so digits
   * pressed from `idleCleared` start a new code with an idle timer of its own.
   */
  const touch = (): void => {
    stopIdleTimer();
    if (collection?.mode !== 'codeDigits' || collection.idleClearMs === undefined) return;
    if (digits.length === 0) return;
    idleTimer = deps.scheduler.schedule(collection.idleClearMs, () => {
      idleTimer = null;
      if (closed) return;
      digits = '';
      deps.idleCleared?.();
    });
  };

  const complete = (entryMode: CollectedDigits['mode']): void => {
    const entry: CollectedDigits = Object.freeze({ mode: entryMode, digits });
    clearEntry();
    deps.completed(entry);
  };

  return Object.freeze({
    mode: (): InputMode => mode,

    setMode(next: Extract<InputMode, 'menu' | 'conversation'>): void {
      if (!FREE_MODES.includes(next)) {
        throw new RangeError('Only the menu and conversation modes can be set directly.');
      }
      if (closed) return;
      clearEntry();
      collection = null;
      mode = next;
    },

    collect(requested: DigitCollection): void {
      const checked = checkedCollection(requested);
      if (closed) return;
      clearEntry();
      collection = checked;
      mode = checked.mode;
    },

    offer(key: DtmfKey): boolean {
      if (closed || collection === null) return false;
      if (key === '*') {
        clearEntry();
        return true;
      }
      if (collection.mode === 'codeDigits') {
        // `#` is no key of a code entry: the digits and a running idle timer stay as they are, and
        // the flow answers it.
        if (key === '#') return false;
        digits += key;
        if (digits.length >= collection.length) complete('codeDigits');
        else touch();
        return true;
      }
      if (key === '#') {
        complete('quantityDigits');
        return true;
      }
      if (digits.length < MAX_QUANTITY_ENTRY_DIGITS) digits += key;
      return true;
    },

    close(): void {
      closed = true;
      clearEntry();
      collection = null;
    },
  });
}
