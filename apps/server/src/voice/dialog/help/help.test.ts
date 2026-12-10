import { isPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import { amountInWords } from '../../templates/amount.js';
import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import { callHarness, type CallHarness } from '../alerts/test-support.js';
import { keypad } from '../keypad/index.js';
import { KEYPAD_CONTEXTS, type CallMode, type KeyTable } from '../types.js';
import { createHelpDialog } from './index.js';
import { NOTHING_TO_REPEAT, NO_KEYS, helpWords } from './words.js';

/*
 * Help (0) and repeat (7) on a real call session over the fake facades. Every test also checks,
 * after it ends, that the intent provider was never asked (the shared harness does).
 */

const MODES: readonly (CallMode | null)[] = [null, 'staffed', 'solo'];

const LINKED_STAFFED =
  'Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6 for your request status, 7 to repeat the last answer, star to pause speech, or the hash key for the keypad menu.';

/** The keys a help text names, in the order it names them: digits, star and the hash key. */
function keysNamed(words: string): DtmfKey[] {
  const named: DtmfKey[] = [];
  for (const match of words.matchAll(/(?<![\w-])([0-9])(?![\w-])|\bstar\b|\bthe hash key\b/g)) {
    const key = match[1] ?? (match[0] === 'star' ? '*' : '#');
    if ((DTMF_KEYS as readonly string[]).includes(key)) named.push(key as DtmfKey);
  }
  return named;
}

/** The keys a table lists as acting, in key order, but the digits of a digit entry. */
function keysThatAct(table: KeyTable): DtmfKey[] {
  return DTMF_KEYS.filter((key) => {
    const action = table.keys[key];
    return action !== undefined && action.kind !== 'codeDigit' && action.kind !== 'quantityDigit';
  });
}

/** A call whose keypad 0 asks for help in the linked context, and 7 asks for a repeat. */
function linkedCall(mode: CallMode): { h: CallHarness; help: ReturnType<typeof createHelpDialog> } {
  const h = callHarness({ start: mode === 'solo' ? 'solo' : 'linked' });
  const help = createHelpDialog(h.deps);
  h.onKey = (key) => {
    if (key === '0') help.help('linked', mode, h.session);
    if (key === '7') help.repeat(h.session);
  };
  return { h, help };
}

/** What the conversation says for the total, from the view when it is said. */
function sayTotal(h: CallHarness): void {
  h.session.speech.say({
    priority: 'answer',
    render: () => {
      const view = h.facades.query.view();
      if (!view.available || !isPaise(view.totalPaise)) return '';
      return `Your current total is ${amountInWords(view.totalPaise)}.`;
    },
  });
}

describe('help', () => {
  it('[T12] 0 in a linked staffed call says the keys of its table in key order, without 8 and 9', () => {
    const { h } = linkedCall('staffed');
    h.press('0');
    h.settle();
    expect(h.fresh()).toEqual([LINKED_STAFFED]);
  });

  it('[T12] in a solo demo help says 8 and 9 in their place in key order', () => {
    const { h } = linkedCall('solo');
    h.press('0');
    h.settle();
    expect(h.fresh()).toEqual([
      'Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6 for your request status, 7 to repeat the last answer, 8 for a review total, 9 to have the simulated cashier review your request, star to pause speech, or the hash key for the keypad menu.',
    ]);
  });

  it('[F03] while speech is paused, help says that star resumes it', () => {
    const { h } = linkedCall('staffed');
    h.session.setPaused(true);
    h.press('0');
    h.settle();
    expect(h.fresh()).toEqual([LINKED_STAFFED.replace('star to pause', 'star to resume')]);
  });

  it('[T12] every context and mode: help names exactly the keys its table lists as acting, in key order', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of MODES) {
        const table = keypad.table(context, mode);
        const words = helpWords(table, false);
        expect(keysNamed(words), `${context} ${String(mode)}`).toEqual(keysThatAct(table));
        for (const key of table.silent) {
          expect(keysNamed(words), `${context} ${String(mode)}`).not.toContain(key);
        }
      }
    }
  });

  it('[T12] every help is short: one or two sentences', () => {
    for (const context of KEYPAD_CONTEXTS) {
      for (const mode of MODES) {
        for (const paused of [false, true]) {
          const words = helpWords(keypad.table(context, mode), paused);
          expect(words.split(/(?<=\.)\s+/).length).toBeLessThanOrEqual(2);
          expect(words).toMatch(/^[A-Z].*\.$/);
        }
      }
    }
  });

  it('[F03] where no key acts, help says so', () => {
    expect(helpWords(keypad.table('pairingWait', 'staffed'), false)).toBe(NO_KEYS);
    expect(helpWords(keypad.table('linked', null), false)).toBe(NO_KEYS);
    expect(NO_KEYS).toBe('There are no keys to press right now.');
  });

  it('[F03] the code entry and the quantity entry are said as one instruction, with counts in words', () => {
    expect(helpWords(keypad.table('pairingCode', 'staffed'), false)).toBe(
      'Enter the six-digit pairing code. Press star to clear the entry.',
    );
    expect(helpWords(keypad.table('guidedQuantity', 'staffed'), false)).toBe(
      'Enter the new quantity, then press the hash key.',
    );
  });

  it('[F03] the welcome, the pairing readback and the guided menus say their own keys', () => {
    expect(helpWords(keypad.table('welcome', null), false)).toBe(
      'Press 0 to hear these choices again, 1 for a solo demo, or 2 for a staffed checkout.',
    );
    expect(helpWords(keypad.table('pairingReadback', 'staffed'), false)).toBe(
      'Press 1 to connect, or 2 to reject.',
    );
    expect(helpWords(keypad.table('guidedItems', 'staffed'), false)).toBe(
      'Press 0 to leave the menu, 1 to choose this item, or 2 for the next item.',
    );
    expect(helpWords(keypad.table('guidedAction', 'solo'), false)).toBe(
      'Press 0 to go back to the item list, 1 to change the quantity, 2 to remove it, 3 for a price review, or 4 for a discount review.',
    );
  });

  it('[F03] a confirmation says its keys, and the digits it ignores are never said', () => {
    expect(helpWords(keypad.table('draftConfirmation', 'staffed'), false)).toBe(
      'Press 1 to send the request, 2 to cancel it, 7 to hear the request again, star to pause speech, or the hash key for the keypad menu.',
    );
    expect(helpWords(keypad.table('withdrawalConfirmation', 'solo'), false)).toBe(
      'Press 1 to withdraw the request, 2 to keep it, 7 to hear the offer again, star to pause speech, or the hash key for the keypad menu.',
    );
  });

  it('[T12] help is a direct answer: 7 says it again, rendered when it is said', () => {
    const { h } = linkedCall('staffed');
    h.press('0');
    h.settle();
    h.fresh();
    h.session.setPaused(true);
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual([LINKED_STAFFED.replace('star to pause', 'star to resume')]);
    expect(h.queued.every((utterance) => utterance.priority === 'answer')).toBe(true);
  });
});

describe('repeat', () => {
  it('[T12] 7 before any answer says there is nothing to repeat yet', () => {
    const { h } = linkedCall('staffed');
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual([NOTHING_TO_REPEAT]);
    expect(NOTHING_TO_REPEAT).toBe('There is nothing to repeat yet.');
  });

  it('[T12] 7 after the total changed speaks the new total, not the earlier one', () => {
    const { h } = linkedCall('staffed');
    sayTotal(h);
    h.settle();
    expect(h.fresh()).toEqual(['Your current total is one thousand one hundred forty rupees.']);
    // Coffee changed to one on the register: the total is now nine hundred rupees.
    h.facades.register.setQuantity('COF-I', 1);
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual(['Your current total is nine hundred rupees.']);
  });

  it('[T12] 7 repeats the latest answer only, once per press', () => {
    const { h } = linkedCall('staffed');
    sayTotal(h);
    h.press('0');
    h.settle();
    h.fresh();
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual([LINKED_STAFFED]);
    h.press('7');
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual([LINKED_STAFFED, LINKED_STAFFED]);
  });

  it('[T12] an interrupted outcome is said again on 7, before the repeated answer', () => {
    const { h } = linkedCall('staffed');
    sayTotal(h);
    h.settle();
    h.session.speech.say({ priority: 'outcome', render: () => 'Your bill now shows one packet.' });
    h.settle();
    h.fresh();
    // The caller cuts into the outcome before it has finished playing, then presses 7 before the
    // quiet window after the interruption has passed.
    h.interrupt();
    h.advance(h.config.timing.alertQuietMs - 1);
    expect(h.fresh()).toEqual([]);
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual([
      'Your bill now shows one packet.',
      'Your current total is one thousand one hundred forty rupees.',
    ]);
  });

  it('[T12] help and repeat work while the model is unavailable', () => {
    const { h } = linkedCall('staffed');
    h.press('0');
    h.advance(0);
    h.press('7');
    h.settle();
    expect(h.fresh()).toEqual([LINKED_STAFFED, LINKED_STAFFED]);
    expect(h.modelCalls()).toBe(0);
  });
});
