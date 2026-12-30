import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { waitToSpeakMs } from '../../../../../../tests/support/mock-relay-caller/speech.js';
import type { ScriptedPlaybackTracker } from '../../../../src/voice/session/index.js';
import {
  SPEECH_DRAIN_MS,
  arm,
  createDialogHarness,
  pendingOf,
  press,
  quantityChange,
  readbackInFlight,
  readbackText,
  say,
  sayPartly,
  speakUp,
  textOf,
  wait,
  withdrawCalls,
  type DialogHarness,
} from './dialog-harness.js';

/*
 * Withdrawal uses the same consent gate as a draft (docs/FEATURES.md, sections 6.2 and 6.5): 6
 * gives the status of an unapproved request and an explicit offer to withdraw it. A fresh 1 after
 * the offer has finished, or a clear yes whose words came late enough after it, with no sign that it
 * was begun before, withdraws it once. 2 and a clear no keep it.
 */

/** The line before the offer is made again for a yes that may have come too early. */
const YES_TOO_EARLY =
  'That may have come too early, so your request was not withdrawn yet. Let me ask again.';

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

  it.each(['withdraw it', 'yes'])(
    '[T06] a spoken "%s" that certainly began after the withdraw offer and its guard window withdraws the request once; the same words again, and a 1, do nothing more (EC-CONS-19)',
    async (yes) => {
      const { h } = withdrawOffered();
      arm(h);
      wait(h, waitToSpeakMs(yes));
      expect(withdrawCalls(h.fake), 'the caller has not answered yet').toEqual([]);
      speakUp(h, yes);
      await settleWithdrawal(h);
      expect(withdrawCalls(h.fake).map((call) => call.result.ok)).toEqual([true]);
      expect(h.fake.requests.sent().map((sent) => sent.status)).toEqual(['WITHDRAWN']);

      speakUp(h, yes);
      press(h, '1');
      wait(h, SPEECH_DRAIN_MS);
      await settleWithdrawal(h);
      expect(withdrawCalls(h.fake), 'nothing more is withdrawn').toHaveLength(1);
      expect(h.fake.requests.sent(), 'nothing more is sent').toHaveLength(1);
    },
  );

  it.each(
    ['withdraw it', 'yes'].flatMap((yes) => [
      { yes, when: 'while the offer plays', armFirst: false },
      { yes, when: 'as its guard window ends, start unknown', armFirst: true },
    ]),
  )(
    '[T06] a spoken "$yes" $when withdraws nothing: the caller hears that it came too early and the offer once more, and only a fresh 1 after that reading withdraws, once',
    async ({ yes, armFirst }) => {
      const { h, request } = withdrawOffered();
      const first = readbackInFlight(h);
      const offer = readbackText(h);
      if (armFirst) arm(h);
      const mark = h.port.mark();
      say(h, yes);
      await settleWithdrawal(h);
      expect(withdrawCalls(h.fake)).toEqual([]);
      expect(h.fake.request.open()?.requestId).toBe(request.requestId);

      const again = readbackInFlight(h);
      expect(again, 'a new reading').not.toBe(first);
      expect(textOf(h, again)).toBe(offer);
      expect(h.port.texts(mark), 'what the caller hears').toEqual([YES_TOO_EARLY, offer]);
      arm(h);
      await settleWithdrawal(h);
      expect(withdrawCalls(h.fake), 'the yes does not count later').toEqual([]);

      press(h, '1');
      await settleWithdrawal(h);
      expect(withdrawCalls(h.fake).map((call) => call.result.ok)).toEqual([true]);
    },
  );

  it('[T06] a spoken no at the withdraw offer keeps the request, and a yes and a 1 after it withdraw nothing (EC-CONS-20)', async () => {
    const { h, request } = withdrawOffered();
    arm(h);
    say(h, 'no');
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.endings.map((ending) => ending.reason)).toEqual(['cancelled']);
    wait(h, SPEECH_DRAIN_MS);
    speakUp(h, 'yes');
    press(h, '1');
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake)).toEqual([]);
    expect(h.fake.request.open()?.requestId, 'the request stays open').toBe(request.requestId);
  });

  it('[T06] spoken approve, apply, close, cancel and send phrases, a yes with other words and a partial yes at the withdraw offer withdraw nothing', async () => {
    const { h, request } = withdrawOffered();
    arm(h);
    wait(h, waitToSpeakMs('yes but not yet'));
    for (const words of [
      'approve it',
      'apply it',
      'close it',
      'cancel it',
      'send it',
      'yes approve it',
      'yes but not yet',
    ]) {
      speakUp(h, words);
      await settleWithdrawal(h);
      expect(withdrawCalls(h.fake), words).toEqual([]);
    }
    sayPartly(h, 'yes');
    wait(h, SPEECH_DRAIN_MS);
    await settleWithdrawal(h);
    expect(withdrawCalls(h.fake)).toEqual([]);
    expect(h.fake.request.open()?.requestId).toBe(request.requestId);
    expect(h.flow.endings, 'nothing ended').toEqual([]);
  });
});
