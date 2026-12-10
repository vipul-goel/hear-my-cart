import type { Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { LineFacts } from '../../../services/facade.js';
import { MAX_INTERRUPTED_READBACKS } from '../../session/types.js';
import { ACTION_KEYS, ITEM_KEYS, MENU_LEFT, QUANTITY_RANGE } from './index.js';
import {
  STOPPED_LINE,
  WITHDRAW_OFFER,
  callHarness,
  readbackOf,
  type CallHarness,
} from './test-support.js';

/*
 * The guided request menu inside a real call session, with the scripted playback tracker and the
 * fake scheduler (docs/FEATURES.md, sections 6.2, 6.4 and 6.5). A stand-in conversation routes
 * each key through the key tables, applies the input of each context, and hands each change the
 * menu returns to a stand-in readback: a draft, read back through the consent gate. Only a fresh
 * 1 after the readback sends. The model is never asked anything.
 */

const COFFEE_FIRST = `Keypad menu. Instant coffee, two packets. ${ITEM_KEYS}`;
const prompt = (name: string): string =>
  `Enter the new quantity for ${name}, then press the hash key.`;

function lineOf(h: CallHarness, sku: Sku): LineFacts {
  const line = h.facades.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line;
}

function methods(h: CallHarness): string[] {
  return h.facades.calls.map((call) => call.method);
}

/** Reads a change back with the readback interrupted until the replays stop. */
function stoppedReadback(h: CallHarness): void {
  h.interruptReadbacks(MAX_INTERRUPTED_READBACKS);
  expect(h.texts().at(-1)).toBe(STOPPED_LINE);
  expect(h.session.gate.pending()).toMatchObject({
    utteranceId: null,
    interruptions: MAX_INTERRUPTED_READBACKS,
  });
}

describe('[T06] keypad path: # after the replays stopped ends the pending confirmation as cancelled', () => {
  it('[T06] a draft: it ends once, as cancelled, nothing is sent, the draft is discarded, and a later 1 is a menu key, not consent', () => {
    const h = callHarness();
    const coffee = lineOf(h, 'COF-I');
    h.propose({ lineId: coffee.lineId, proposal: { kind: 'setQuantity', quantity: 1 } });
    h.settle();
    expect(h.texts()).toEqual([readbackOf('setQuantity')]);
    stoppedReadback(h);

    const before = h.sentCount();
    h.press('#');
    expect(h.record.endings).toHaveLength(1);
    expect(h.record.endings[0]).toMatchObject({
      reason: 'cancelled',
      confirmation: { subject: { kind: 'draft' }, state: 'cancelled' },
    });
    expect(h.session.gate.pending()).toBeNull();
    expect(h.record.context).toBe('guidedItems');
    expect(h.texts(before)).toEqual([COFFEE_FIRST]);
    expect(h.facades.calls[1]).toMatchObject({
      method: 'draft.discard',
      reason: 'cancelled',
      discarded: true,
    });
    expect(h.facades.draft.current()).toBeNull();

    h.press('1');
    expect(h.record.context).toBe('guidedAction');
    expect(h.texts().at(-1)).toBe(`You chose instant coffee. ${ACTION_KEYS}`);
    expect(h.record.consents).toEqual([]);
    expect(h.facades.requests.sent()).toEqual([]);
    expect(h.record.endings).toHaveLength(1);
    expect(methods(h)).toEqual(['draft.create', 'draft.discard']);
    expect(h.modelCalls()).toBe(0);
  });

  it('[T06] a withdraw offer: it ends once, as cancelled, the request is kept and nothing is withdrawn, and a later 1 is a menu key', () => {
    const h = callHarness();
    h.propose({ lineId: lineOf(h, 'BRD').lineId, proposal: { kind: 'remove' } });
    h.armReadback();
    h.press('1');
    expect(h.record.requests).toHaveLength(1);
    const [request] = h.record.requests;
    if (request === undefined) throw new Error('No request was sent.');

    const offer = h.offerWithdrawal(request);
    expect(h.texts().at(-1)).toBe(WITHDRAW_OFFER);
    stoppedReadback(h);
    h.press('#');
    expect(h.record.endings).toHaveLength(1);
    expect(h.record.endings[0]).toMatchObject({
      reason: 'cancelled',
      confirmation: {
        id: offer.id,
        subject: { kind: 'withdrawal', requestId: request.requestId },
        state: 'cancelled',
      },
    });
    expect(h.session.gate.pending()).toBeNull();
    expect(h.record.context).toBe('guidedItems');

    h.press('1');
    expect(h.record.context).toBe('guidedAction');
    expect(methods(h)).toEqual(['draft.create', 'request.submit']);
    expect(h.record.consents).toHaveLength(1);
    expect(h.facades.requests.sent()).toEqual([request]);
    expect(h.facades.request.open()).toEqual(request);
    expect(h.modelCalls()).toBe(0);
  });

  it('[T06] # while the readback is still read, armed, or waiting to be read again is the gate’s: the menu does not open and the confirmation stays', () => {
    const h = callHarness();
    h.propose({ lineId: lineOf(h, 'COF-I').lineId, proposal: { kind: 'remove' } });
    h.settle();
    h.press('#');
    expect(h.session.gate.pending()?.state).toBe('reading');
    h.interruptReadbacks(1);
    h.press('#');
    expect(h.session.gate.pending()?.interruptions).toBe(1);
    h.armReadback();
    h.press('#');
    expect(h.session.gate.pending()?.state).toBe('armed');
    expect(h.record.steps).toEqual([]);
    expect(h.record.endings).toEqual([]);
    expect(h.record.context).toBe('draftConfirmation');
    h.press('1');
    expect(h.facades.requests.sent()).toHaveLength(1);
  });

  it('[T06] after the menu ended a confirmation, the change it hands back is a fresh draft: only a fresh 1 after its own readback sends, once', () => {
    const h = callHarness();
    const coffee = lineOf(h, 'COF-I');
    h.propose({ lineId: coffee.lineId, proposal: { kind: 'setQuantity', quantity: 1 } });
    stoppedReadback(h);
    h.press('#', '1', '1', '3', '#');
    expect(h.record.changes.at(-1)).toEqual({
      lineId: coffee.lineId,
      proposal: { kind: 'setQuantity', quantity: 3 },
    });
    expect(h.record.context).toBe('draftConfirmation');
    expect(h.texts().at(-1)).toBe(readbackOf('setQuantity'));
    h.press('1');
    expect(h.facades.requests.sent()).toEqual([]);
    h.armReadback();
    h.press('1');
    h.press('1');
    const sent = h.facades.requests.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      lineId: coffee.lineId,
      kind: 'setQuantity',
      proposedQuantity: 3,
    });
    expect(h.record.endings.map((ending) => ending.reason)).toEqual(['cancelled']);
    expect(h.modelCalls()).toBe(0);
  });
});

describe('[T12] keypad path: a correction with no model', () => {
  it('[T12] EC-PAUSE-12: #, 2 until instant coffee is offered, 1, 1 for quantity, 1#, the readback and a fresh 1 send one request, with no model call', () => {
    const h = callHarness({
      lines: [
        { sku: 'RIC', quantity: 1 },
        { sku: 'BRD', quantity: 1 },
        { sku: 'COF-I', quantity: 2 },
        { sku: 'TEA', quantity: 1 },
      ],
    });
    const coffee = lineOf(h, 'COF-I');
    h.press('#');
    expect(h.texts()).toEqual([`Keypad menu. Rice, one bag. ${ITEM_KEYS}`]);
    h.press('2', '2');
    expect(h.texts().slice(-2)).toEqual([
      `Bread, one loaf. ${ITEM_KEYS}`,
      `Instant coffee, two packets. ${ITEM_KEYS}`,
    ]);
    h.press('1');
    expect(h.texts().at(-1)).toBe(`You chose instant coffee. ${ACTION_KEYS}`);
    h.press('1');
    expect(h.texts().at(-1)).toBe(prompt('instant coffee'));
    h.press('1', '#');
    expect(h.record.changes).toEqual([
      { lineId: coffee.lineId, proposal: { kind: 'setQuantity', quantity: 1 } },
    ]);
    expect(h.texts().at(-1)).toBe(readbackOf('setQuantity'));
    expect(h.facades.requests.sent()).toEqual([]);

    h.armReadback();
    h.press('1');
    h.press('1');
    const sent = h.facades.requests.sent();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      lineId: coffee.lineId,
      kind: 'setQuantity',
      proposedQuantity: 1,
    });

    // The cashier changes the coffee to one: the menu then reads the bill as it is now.
    h.facades.register.setQuantity('COF-I', 1);
    h.press('#', '2', '2');
    expect(h.texts().at(-1)).toBe(`Instant coffee, one packet. ${ITEM_KEYS}`);
    expect(h.modelCalls()).toBe(0);
  });

  it('[F04] each of the four request kinds reaches a readback by keypad alone, and nothing is sent before a fresh 1 (F04 AC12)', () => {
    const paths = [
      {
        keys: ['#', '1', '1', '3', '#'],
        sku: 'COF-I',
        proposal: { kind: 'setQuantity', quantity: 3 },
      },
      { keys: ['#', '2', '2', '1', '2'], sku: 'BRD', proposal: { kind: 'remove' } },
      { keys: ['#', '2', '1', '3'], sku: 'RIC', proposal: { kind: 'priceReview' } },
      { keys: ['#', '2', '1', '4'], sku: 'RIC', proposal: { kind: 'discountReview' } },
    ] as const;
    for (const path of paths) {
      const h = callHarness();
      const line = lineOf(h, path.sku);
      h.press(...path.keys);
      expect(h.record.changes).toEqual([{ lineId: line.lineId, proposal: path.proposal }]);
      expect(h.facades.calls).toHaveLength(1);
      expect(h.facades.calls[0]).toMatchObject({
        method: 'draft.create',
        lineId: line.lineId,
        result: { ok: true },
      });
      expect(h.session.gate.pending()?.state).toBe('reading');
      expect(h.facades.requests.sent()).toEqual([]);
      expect(h.modelCalls()).toBe(0);
    }
  });

  it('[T12] EC-PAUSE-18: 35# in the quantity entry is thirty-five, and neither 3 nor 5 acts as a key', () => {
    const h = callHarness();
    h.press('#', '1', '1');
    expect(h.session.input.mode()).toBe('quantityDigits');
    h.press('3', '5', '#');
    expect(h.record.changes).toEqual([
      { lineId: lineOf(h, 'COF-I').lineId, proposal: { kind: 'setQuantity', quantity: 35 } },
    ]);
    expect(h.record.otherKeys).toEqual([]);
    expect(h.record.otherEntries).toEqual([]);
    expect(h.record.steps.map((step) => step.kind)).toEqual(['menu', 'menu', 'menu', 'change']);
  });

  it('[T12] EC-PAUSE-14: 0# in the quantity entry reaches a removal readback', () => {
    const h = callHarness();
    h.press('#', '2', '2', '1', '1', '0', '#');
    expect(h.record.changes).toEqual([
      { lineId: lineOf(h, 'BRD').lineId, proposal: { kind: 'remove' } },
    ]);
    expect(h.texts().at(-1)).toBe(readbackOf('remove'));
  });

  it('[T12] EC-PAUSE-15: 2# for coffee at two is refused as no change: no draft, no confirmation and nothing sent', () => {
    const h = callHarness();
    h.press('#', '1', '1', '2', '#');
    expect(h.record.changes).toHaveLength(1);
    expect(h.record.refusals).toEqual(['noChange']);
    expect(h.facades.draft.current()).toBeNull();
    expect(h.session.gate.pending()).toBeNull();
    expect(h.facades.requests.sent()).toEqual([]);
  });

  it('[T12] EC-PAUSE-16 and EC-PAUSE-17: 100# and # alone prompt again in the quantity entry, and the next entry is taken', () => {
    const h = callHarness();
    h.press('#', '1', '1');
    const before = h.sentCount();
    h.press('1', '0', '0', '#');
    h.press('#');
    expect(h.texts(before)).toEqual([
      `${QUANTITY_RANGE} ${prompt('instant coffee')}`,
      prompt('instant coffee'),
    ]);
    expect(h.session.input.mode()).toBe('quantityDigits');
    expect(h.record.changes).toEqual([]);
    h.press('4', '#');
    expect(h.record.changes).toEqual([
      { lineId: lineOf(h, 'COF-I').lineId, proposal: { kind: 'setQuantity', quantity: 4 } },
    ]);
  });

  it('[T12] * in the quantity entry clears the digits typed so far', () => {
    const h = callHarness();
    h.press('#', '1', '1', '3', '*', '4', '#');
    expect(h.record.changes).toEqual([
      { lineId: lineOf(h, 'COF-I').lineId, proposal: { kind: 'setQuantity', quantity: 4 } },
    ]);
  });

  it('[T12] EC-PAUSE-20: 0 in the item list leaves the menu; the call is back on its own keys, and # opens the menu again', () => {
    const h = callHarness();
    h.press('#', '2', '0');
    expect(h.texts().at(-1)).toBe(MENU_LEFT);
    expect(h.record.context).toBe('linked');
    expect(h.session.input.mode()).toBe('conversation');
    h.press('#');
    expect(h.texts().at(-1)).toBe(COFFEE_FIRST);
    expect(h.record.context).toBe('guidedItems');
    expect(h.session.input.mode()).toBe('menu');
  });
});
