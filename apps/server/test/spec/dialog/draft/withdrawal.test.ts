import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { ScriptedPlaybackTracker } from '../../../../src/voice/session/index.js';
import {
  SPEECH_DRAIN_MS,
  arm,
  createDialogHarness,
  pendingOf,
  press,
  quantityChange,
  say,
  wait,
  withdrawCalls,
  type DialogHarness,
} from './dialog-harness.js';

/*
 * Withdrawal uses the same consent gate as a draft (docs/FEATURES.md, sections 6.2 and 6.5): 6
 * gives the status of an unapproved request and an explicit offer to withdraw it, a fresh 1 after
 * the offer has finished withdraws it once, and 2 keeps it.
 */

interface Offered {
  readonly h: DialogHarness<ScriptedPlaybackTracker>;
  readonly request: Request;
}

/**
 * A call that sent "instant coffee from two to one", which the cashier's screen then showed, and
 * on which the caller pressed 6: the offer to withdraw it is being read.
 */
function withdrawOffered(): Offered {
  const h = createDialogHarness({ propose: (fake) => quantityChange(fake, 'COF-I', 1) });
  arm(h);
  press(h, '1');
  const [sent] = h.fake.requests.sent();
  if (sent === undefined) throw new Error('The request was not sent.');
  const request = h.fake.requests.update(sent.requestId, { status: 'DELIVERED' });
  wait(h, SPEECH_DRAIN_MS);
  press(h, '6');
  return { h, request };
}

/** Lets the withdrawal the facade was asked for complete. */
async function settleWithdrawal(h: DialogHarness): Promise<void> {
  await h.scheduler.advanceByAsync(0);
}

describe('[T06] withdrawal through the consent gate', () => {
  it('[T06] the offer is bound to the request and its version; an early 1 does nothing, a fresh 1 withdraws once, and a second 1 does nothing (EC-CONS-19)', async () => {
    const { h, request } = withdrawOffered();
    const offer = pendingOf(h);
    expect(offer.call).toBe(h.fake.callHandle);
    expect(offer.subject).toEqual({ kind: 'withdrawal', requestId: request.requestId });
    expect(offer.targetVersion).toBe(request.version);

    press(h, '1');
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake), 'the early 1 withdraws nothing').toEqual([]);
    expect(h.fake.request.open()?.status).toBe('DELIVERED');

    arm(h);
    press(h, '1');
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake).map((call) => call.result.ok)).toEqual([true]);
    expect(h.fake.requests.sent().map((sent) => sent.status)).toEqual(['WITHDRAWN']);

    press(h, '1');
    await settleWithdrawal(h);
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake), 'a second 1 withdraws nothing').toHaveLength(1);
  });

  it('[T06] 2 at the withdraw offer keeps the request, and a later 1 withdraws nothing (EC-CONS-20)', async () => {
    const { h, request } = withdrawOffered();
    arm(h);
    press(h, '2');
    await settleWithdrawal(h);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.endings.map((ending) => ending.reason)).toEqual(['cancelled']);
    expect(withdrawCalls(h.fake)).toEqual([]);
    expect(h.fake.request.open()?.requestId, 'the request stays open').toBe(request.requestId);

    press(h, '1');
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake)).toEqual([]);
    expect(h.fake.request.open()?.requestId).toBe(request.requestId);
  });

  it('[T06] spoken withdraw or yes at the withdraw offer withdraws nothing', async () => {
    const { h, request } = withdrawOffered();
    arm(h);
    say(h, 'withdraw it');
    say(h, 'yes');
    wait(h, SPEECH_DRAIN_MS);
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake)).toEqual([]);
    expect(h.fake.request.open()?.requestId).toBe(request.requestId);
  });
});
