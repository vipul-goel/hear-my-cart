import { CommandIdSchema, type LineRequest } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../services/requests/test-support.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { lineChangeKey } from '../types.js';
import type { ConversationParts } from './index.js';
import { APPROVED_WAITING } from './words.js';
import {
  QUIET_MS,
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * Request outcomes and the messages of the call: every status is said at the outcome priority
 * whether alerts are on or off, an outcome about a register write shares that write's coalescing
 * key, and an interrupted outcome is kept and said again: at the next pause, and on 6 or 7. 7 then
 * says nothing more when the outcome was the last thing said, as the request's status has the same
 * words, and the last answer when that answer came after the outcome.
 */

/** Declares every utterance sent so far heard to the end. */
function heardAll(h: ConversationHarness): void {
  for (const sent of h.tracker.sent()) h.tracker.finish(sent.id);
}

/** The request the call sent, which changes or reviews a line, as it stands now. */
function sentRequest(h: ConversationHarness): LineRequest {
  const [sent] = h.fakes.requests.sent();
  if (sent === undefined) throw new Error('expected a request');
  return lineChange(sent);
}

/** The words the status template gives for the request as it stands now. */
function statusNow(h: ConversationHarness): string {
  return requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
}

/** A staffed call that has sent a request, with every line heard and nothing fresh. */
async function callWithRequest(
  options: Parameters<typeof staffedCall>[0] = {},
): Promise<ConversationHarness> {
  const h = await staffedCall(options);
  await sendRemovalOfFirstItem(h);
  heardAll(h);
  h.fresh();
  h.freshCalls();
  return h;
}

describe('[T12][F03] request outcomes', () => {
  it('[T12][F03] each status is said at the outcome priority while alerts are off', async () => {
    let parts: ConversationParts | null = null;
    const h = await staffedCall({
      parts: (real) => {
        parts = real;
        return real;
      },
    });
    await sendRemovalOfFirstItem(h);
    const said = h.said();
    expect(said.at(-1)).toBe(statusNow(h));
    const outcome = h.queued.at(-1);
    expect(outcome?.priority).toBe('outcome');
    expect(outcome?.coalesceKey).toBeUndefined();
    expect((parts as ConversationParts | null)?.alerts.settings()).toEqual({
      repeats: false,
      discounts: false,
      watchedLineId: null,
    });
    h.fresh();
    h.fakes.requests.update(sentRequest(h).requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh()).toEqual([statusNow(h)]);
    expect(h.queued.at(-1)?.priority).toBe('outcome');
    expect(h.intents.calls).toBe(0);
  });

  it('[T12][F03] an outcome is said while speech is paused', async () => {
    const h = await callWithRequest();
    h.press('*');
    await h.settle();
    h.fresh();
    h.fakes.requests.update(sentRequest(h).requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh()).toEqual([statusNow(h)]);
  });

  it('[F07] an approval is said only by the two-second notice, at the outcome priority', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    const now = h.scheduler.now();
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      decision: 'approved',
      commandId: CommandIdSchema.parse('fake-approved-command'),
      timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
    });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([]);
    h.fakes.pairing.deliver({
      kind: 'announcement',
      announcement: { kind: 'approvedWaiting', requestId: request.requestId },
    });
    await h.settle();
    expect(h.fresh()).toEqual([APPROVED_WAITING]);
    expect(APPROVED_WAITING).toBe('Approved. I’m waiting for the register.');
    expect(h.queued.at(-1)?.priority).toBe('outcome');
  });

  it('[F03] the verified outcome of a register write and the alert for that write make one announcement', async () => {
    const resolver = scriptedResolver();
    const h = await callWithRequest({ parts: (real) => ({ ...real, resolver }) });
    const request = sentRequest(h);
    // The caller watches the line of the request.
    resolver.next = { kind: 'watch', lineId: request.lineId };
    h.speak('watch it');
    await h.settle(QUIET_MS * 2);
    heardAll(h);
    h.fresh();

    // The cashier's write, then the request settles on it.
    h.fakes.register.setQuantity('COF-I', 0);
    const view = h.fakes.query.view();
    if (!view.available) throw new Error('expected the bill');
    const removed = view.removed.find((line) => line.lineId === request.lineId);
    if (removed === undefined) throw new Error('expected the removed line');
    const now = h.scheduler.now();
    h.fakes.requests.update(request.requestId, {
      status: 'VERIFIED',
      decision: 'approved',
      commandId: CommandIdSchema.parse('fake-approved-command'),
      origin: 'COMMAND',
      observed: {
        revision: view.revision,
        lineVersion: removed.version,
        quantity: 0,
        discountPaise: 0,
      },
      timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
    });
    await h.settle(5_000);
    const key = lineChangeKey(request.lineId, removed.version);
    const aboutTheWrite = h.queued.filter((utterance) => utterance.coalesceKey === key);
    expect(aboutTheWrite.map((utterance) => utterance.priority)).toEqual(['alert', 'outcome']);
    expect(h.fresh()).toEqual([statusNow(h)]);
  });
});

describe('[T12][F03] an interrupted outcome', () => {
  /** A call whose last answer is the total, with an outcome sent and then interrupted. */
  async function interruptedOutcome(): Promise<{
    readonly h: ConversationHarness;
    readonly total: string;
    readonly outcome: string;
  }> {
    const h = await callWithRequest();
    h.press('3');
    await h.settle();
    const [total] = h.fresh();
    heardAll(h);
    h.fakes.requests.update(sentRequest(h).requestId, { status: 'DELIVERED' });
    await h.settle();
    const [outcome] = h.fresh();
    if (total === undefined || outcome === undefined) throw new Error('expected both lines');
    h.interrupt();
    await h.settle();
    return { h, total, outcome };
  }

  it('[T12][F03] is kept and said again at the next pause in the conversation', async () => {
    const { h, outcome } = await interruptedOutcome();
    expect(h.fresh()).toEqual([]);
    await h.settle(QUIET_MS);
    expect(h.fresh()).toEqual([outcome]);
  });

  it('[T12][F03] 7 says it again once when it was said last, with no status after it in the same words and without the last answer', async () => {
    const { h, outcome } = await interruptedOutcome();
    expect(statusNow(h), 'the status, in the words of the outcome').toBe(outcome);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([outcome]);
    // It was said once: the pause after it does not say it again.
    await h.settle(QUIET_MS * 2);
    expect(h.fresh()).toEqual([]);
  });

  it('[T12][F03] 7 says it again before the last answer, when that answer was said after it', async () => {
    const { h, total, outcome } = await interruptedOutcome();
    h.press('3');
    await h.settle();
    expect(h.fresh(), 'the total asked for again, the last thing said').toEqual([total]);
    heardAll(h);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([outcome, total]);
    expect(total).toBe(queryAnswer(h.fakes.query.view(), { field: 'total' }));
    // It was said once: the pause after it does not say it again.
    await h.settle(QUIET_MS * 2);
    expect(h.fresh()).toEqual([]);
  });

  it('[T12][F06] 6 says it again, then the status, and not the last answer', async () => {
    const { h, outcome } = await interruptedOutcome();
    h.press('6');
    await h.settle();
    const said = h.fresh();
    expect(said.slice(0, 2)).toEqual([outcome, statusNow(h)]);
    // The request is still unapproved, so the offer to withdraw it follows.
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    expect(said).toHaveLength(3);
    expect(said).not.toContain(queryAnswer(h.fakes.query.view(), { field: 'total' }));
    await h.settle(QUIET_MS * 2);
    expect(h.fresh()).not.toContain(outcome);
  });
});

describe('[F08] the end of the lane', () => {
  it('[F08] alerts stop and the resolver forgets, and the conversation says only the words to pair again', async () => {
    const h = await staffedCall();
    h.fakes.pairing.endLink('laneReset');
    await h.settle(5_000);
    expect(h.freshCalls()).toEqual([
      'alerts.stop',
      'resolver.reset',
      'alerts.stop',
      'resolver.reset',
    ]);
    expect(h.fresh()).toEqual([
      'The cashier reset this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.',
    ]);
  });
});
