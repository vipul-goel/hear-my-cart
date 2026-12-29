import { CommandIdSchema, type RequestId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { MENU_LEFT } from '../guided/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import { NO_ACTION_PROMPT_INTERVAL_MS } from '../types.js';
import {
  CONNECTED,
  DEMO_CHECKOUT_CLOSED,
  NOTHING_WAITING,
  REVIEW_TOTAL_WAITS,
  noActionWords,
} from './words.js';
import {
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * Keys in the linked call, in the keypad menu and in a solo demo: each key goes to one dialog
 * module, or to the query templates, and works with no model; a key with no action gets one short
 * fixed prompt that is true where the caller is.
 */

const LINKED_NO_ACTION = 'That key does nothing here. Press 0 for help.';
const ITEMS_NO_ACTION = 'That key does nothing here. Press 0 to leave the keypad menu.';
const ACTION_NO_ACTION = 'That key does nothing here. Press 0 to go back to the item list.';

function view(h: ConversationHarness) {
  return h.fakes.query.view();
}

/** The cashier approves the request: it is APPROVED_PENDING, which is never announced as such. */
function approve(h: ConversationHarness, requestId: RequestId): void {
  const now = h.scheduler.now();
  const current = h.fakes.requests.sent().find((request) => request.requestId === requestId);
  if (current === undefined) throw new Error('expected the request');
  h.fakes.requests.update(requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...current.timestamps, approvedAt: now, updatedAt: now },
  });
}

describe('[T12] the keys of the linked call work with no model', () => {
  it('[T12] each key of the linked call goes to exactly one dialog module, or to a template alone', async () => {
    // The module each key reaches; none for the keys the query and status templates answer, the
    // keys with no action and the silent keys.
    const routes: readonly (readonly [string, readonly string[]])[] = [
      ['0', ['help.help']],
      ['1', []],
      ['2', []],
      ['3', []],
      ['4', []],
      ['5', []],
      ['6', []],
      ['7', ['help.repeat']],
      ['8', []],
      ['9', []],
      ['*', ['pause.toggle']],
      ['#', ['guided.open']],
    ];
    for (const [key, calls] of routes) {
      const h = await staffedCall();
      h.press(key);
      await h.settle();
      expect(h.freshCalls(), key).toEqual(calls);
      expect(h.intents.calls, key).toBe(0);
      expect(
        h.trace.filter((entry) => entry.startsWith('facade')),
        key,
      ).toEqual([]);
    }
  });

  it('[T12][F03] 0 says the keys of the linked call', async () => {
    const h = await staffedCall();
    h.press('0');
    await h.settle();
    expect(h.fresh()).toEqual([helpWords(keypad.table('linked', 'staffed'), false)]);
    expect(h.freshCalls()).toEqual(['help.help']);
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F02] 3, 4 and 5 are answered from the query templates alone: the total, the latest changes, the discounts', async () => {
    const h = await staffedCall();
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([queryAnswer(view(h), { field: 'total' })]);
    h.press('4');
    await h.settle();
    expect(h.fresh()).toEqual([queryAnswer(view(h), { field: 'changes' })]);
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([queryAnswer(view(h), { field: 'discount' })]);
    expect(h.freshCalls()).toEqual([]);
    expect(h.queued.slice(-3).map((utterance) => utterance.priority)).toEqual([
      'answer',
      'answer',
      'answer',
    ]);
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F02] an answer is rendered from the bill as it is when it is sent', async () => {
    const h = await staffedCall();
    const before = queryAnswer(view(h), { field: 'total' });
    h.press('3');
    h.fakes.register.scan('RIC');
    await h.settle();
    const [said] = h.fresh();
    expect(said).toBe(queryAnswer(view(h), { field: 'total' }));
    expect(said).not.toBe(before);
  });

  it('[T12][F06] 6 with no request says there is none and offers nothing', async () => {
    const h = await staffedCall();
    h.press('6');
    await h.settle();
    expect(h.fresh()).toEqual([requestStatusAnswer(null, view(h))]);
    expect(h.freshCalls()).toEqual([]);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.inputMode()).toBe('conversation');
  });

  it('[T12][F03] 7 says the last answer again, rendered from the latest state', async () => {
    const h = await staffedCall();
    h.press('7');
    await h.settle();
    // The line that connected the call is the last answer so far.
    expect(h.fresh()).toEqual([CONNECTED]);
    h.press('3');
    await h.settle();
    const [first] = h.fresh();
    h.fakes.register.scan('BRD');
    h.press('7');
    await h.settle();
    const [again] = h.fresh();
    expect(again).toBe(queryAnswer(view(h), { field: 'total' }));
    expect(again).not.toBe(first);
    expect(h.freshCalls()).toEqual(['help.repeat', 'help.repeat']);
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F03] star pauses and resumes speech, and keys still work while paused', async () => {
    const h = await staffedCall();
    h.press('*');
    await h.settle();
    expect(h.fresh()).toEqual([SPEECH_PAUSED]);
    expect(h.callSession.paused()).toBe(true);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([queryAnswer(view(h), { field: 'total' })]);
    h.press('0');
    await h.settle();
    expect(h.fresh()).toEqual([helpWords(keypad.table('linked', 'staffed'), true)]);
    h.press('*');
    await h.settle();
    expect(h.fresh()).toEqual([SPEECH_RESUMED]);
    expect(h.callSession.paused()).toBe(false);
    expect(h.freshCalls()).toEqual(['pause.toggle', 'help.help', 'pause.toggle']);
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F04] the hash key opens the keypad menu, which takes keys only, and 0 leaves it', async () => {
    const h = await staffedCall();
    h.press('#');
    await h.settle();
    expect(h.fresh()).toHaveLength(1);
    expect(h.freshCalls()).toEqual(['guided.open']);
    expect(h.inputMode()).toBe('menu');
    h.press('0');
    await h.settle();
    expect(h.fresh()).toEqual([MENU_LEFT]);
    expect(h.freshCalls()).toEqual(['guided.act']);
    expect(h.inputMode()).toBe('conversation');
    // Back in the linked call, 3 is the total again.
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([queryAnswer(view(h), { field: 'total' })]);
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F04] the keypad menu leads to a quantity entry whose digits are never hotkeys', async () => {
    const h = await staffedCall();
    h.press('#');
    h.press('1');
    h.press('1');
    await h.settle();
    h.fresh();
    expect(h.freshCalls()).toEqual(['guided.open', 'guided.act', 'guided.act']);
    expect(h.inputMode()).toBe('quantityDigits');
    // 3 is a digit of the entry here, not the total.
    h.press('3');
    h.press('#');
    await h.settle();
    expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
    expect(h.freshCalls()).toEqual(['guided.quantity', 'draft.propose']);
    expect(h.inputMode()).toBe('conversation');
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F05] 6 offers to withdraw the open request only while it is unapproved', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    const [sent] = h.fakes.requests.sent();
    if (sent === undefined) throw new Error('expected a request');
    expect(sent.status).toBe('QUEUED');
    h.fresh();
    h.freshCalls();

    h.press('6');
    await h.settle();
    expect(h.callSession.gate.pending()?.subject).toEqual({
      kind: 'withdrawal',
      requestId: sent.requestId,
    });
    expect(h.freshCalls()).toEqual(['draft.offerWithdrawal']);
    const [status] = h.fresh();
    expect(status).toBe(requestStatusAnswer(h.fakes.request.latest(), view(h)));
    // 2 keeps the request: nothing is withdrawn.
    await h.armReadback();
    h.press('2');
    await h.settle();
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.trace).not.toContain('facade request.withdraw');
    expect(h.inputMode()).toBe('conversation');

    // Delivered is still unapproved: the offer again.
    h.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
    h.press('6');
    await h.settle();
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    await h.armReadback();
    h.press('2');
    await h.settle();

    // Once the cashier approved, 6 gives the status alone.
    approve(h, sent.requestId);
    await h.settle();
    h.fresh();
    h.freshCalls();
    h.press('6');
    await h.settle();
    expect(h.fresh()).toEqual([requestStatusAnswer(h.fakes.request.latest(), view(h))]);
    expect(h.freshCalls()).toEqual([]);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.trace).not.toContain('facade request.withdraw');
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F05] 6 offers to withdraw a request the cashier is checking with the shopper, and only consent withdraws it', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    const [sent] = h.fakes.requests.sent();
    if (sent === undefined) throw new Error('expected a request');
    // Check with shopper: the request is DISCUSS, still unapproved.
    h.fakes.requests.update(sent.requestId, { status: 'DISCUSS', decision: 'discuss' });
    await h.settle();
    h.fresh();
    h.freshCalls();

    h.press('6');
    await h.settle();
    expect(h.fakes.request.latest()?.status).toBe('DISCUSS');
    expect(h.callSession.gate.pending()?.subject).toEqual({
      kind: 'withdrawal',
      requestId: sent.requestId,
    });
    expect(h.freshCalls()).toEqual(['draft.offerWithdrawal']);
    const [status] = h.fresh();
    expect(status).toBe(requestStatusAnswer(h.fakes.request.latest(), view(h)));
    expect(h.trace).not.toContain('facade request.withdraw');

    // The fresh 1 after the offer has been heard withdraws it, from the draft dialog's consent.
    await h.armReadback();
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent()[0]?.status).toBe('WITHDRAWN');
    expect(h.trace.filter((entry) => entry === 'facade request.withdraw')).toHaveLength(1);
    // Inside the draft dialog's `consented`: after it starts and before it returns.
    const consentStart = h.trace.lastIndexOf('draft.consented');
    const withdrawal = h.trace.indexOf('facade request.withdraw');
    expect(withdrawal).toBeGreaterThan(consentStart);
    expect(withdrawal).toBeLessThan(h.trace.indexOf('/draft.consented', consentStart));
    expect(h.intents.calls).toBe(0);
  });
});

describe('[T12] a key with no action', () => {
  it('[T12] gets one short fixed prompt pointing to 0, at most once in 10 seconds', async () => {
    const h = await staffedCall();
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([LINKED_NO_ACTION]);
    h.press('2');
    await h.settle(NO_ACTION_PROMPT_INTERVAL_MS - 1);
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    h.press('2');
    await h.settle();
    expect(h.fresh()).toEqual([LINKED_NO_ACTION]);
    expect(NO_ACTION_PROMPT_INTERVAL_MS).toBe(10_000);
    expect(h.freshCalls()).toEqual([]);
    expect(h.fakes.calls).toEqual([]);
  });

  it('[T12] the prompt is true where the caller is: 0 is help, leaves the menu, or goes back to the list', async () => {
    const h = await staffedCall();
    h.press('#');
    await h.settle();
    h.fresh();
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([ITEMS_NO_ACTION]);
    await h.settle(NO_ACTION_PROMPT_INTERVAL_MS);
    h.press('1');
    await h.settle();
    h.fresh();
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([ACTION_NO_ACTION]);
    expect(noActionWords(keypad.table('guidedAction', 'staffed'))).toBe(ACTION_NO_ACTION);
    expect(noActionWords(keypad.table('linked', 'solo'))).toBe(LINKED_NO_ACTION);
  });

  it('[T12][F01] 8 and 9 on a staffed call are ignored silently, wherever they have no action', async () => {
    const h = await staffedCall();
    h.press('8');
    h.press('9');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    h.press('#');
    await h.settle();
    h.fresh();
    h.press('8');
    h.press('9');
    h.press('1');
    await h.settle();
    h.fresh();
    h.press('9');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    expect(h.trace.filter((entry) => entry.startsWith('facade'))).toEqual([]);
    // The silent keys did not use up the prompt: the next key with no action gets it.
    h.press('5');
    await h.settle();
    expect(h.fresh()).toEqual([ACTION_NO_ACTION]);
  });
});

describe('[F01] the keys of a solo demo', () => {
  it('[F01] 9 with nothing waiting says that nothing is waiting for the simulated cashier', async () => {
    const h = await soloCall();
    h.press('9');
    await h.settle();
    expect(h.fresh()).toEqual([NOTHING_WAITING]);
    expect(h.trace.filter((entry) => entry.startsWith('facade'))).toEqual([
      'facade session.startSolo',
      'facade session.soloSignal',
    ]);
    expect(h.freshCalls()).toEqual([]);
  });

  it('[F01] 9 with a request waiting goes to the simulated cashier, and says nothing itself', async () => {
    const h = await soloCall();
    await sendRemovalOfFirstItem(h);
    h.fresh();
    h.press('9');
    await h.settle();
    expect(h.fresh()).toEqual([]);
    expect(h.trace.at(-1)).toBe('facade session.soloSignal');
  });

  it('[F01] 8 waits while a request is open; with none open, the review total is said, and after it a closed checkout says so', async () => {
    const h = await soloCall();
    await sendRemovalOfFirstItem(h);
    h.fresh();
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([REVIEW_TOTAL_WAITS]);

    const closed = await soloCall();
    closed.press('8');
    await closed.settle();
    // The simulated cashier announces the review total, and the call says it, with what to say to
    // hear it again: the line is the call's own, also right after the 8.
    expect(closed.fresh()).toEqual([
      'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees. Say repeat to hear it again.',
    ]);
    expect(closed.fakes.query.view()).toMatchObject({ state: 'READY' });
    closed.fakes.register.setState('CLOSED');
    closed.press('9');
    await closed.settle();
    expect(closed.fresh()).toEqual([DEMO_CHECKOUT_CLOSED]);
    expect(closed.intents.calls).toBe(0);
  });

  it('[F01] 1 and 2 have no action in a solo demo', async () => {
    const h = await soloCall();
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([LINKED_NO_ACTION]);
    expect(h.trace).not.toContain('facade request.submit');
  });
});
