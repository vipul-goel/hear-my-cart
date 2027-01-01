import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  SPEECH_ON,
  cutOff,
  prompt,
} from '../../session/playback/test-support.js';
import {
  approveAndVerify,
  callUnderWay,
  type CallThatReads,
} from '../reading/in-a-call/test-support.js';
import { RICE, TEA, coalesceMs } from './key-lines-support.js';
import { requestSentByVoice } from './test-support.js';

/*
 * An outcome in a whole call, when the caller's voice cuts it off and goes on (docs/EDGE_CASES.md,
 * EC-SPEECH-12; docs/TEST_PLAN.md, T12 and T13): it is said again at the next pause, and a caller who
 * still speaks is no pause. The sound can come from somebody beside them, so no words may follow.
 *
 * Two outcomes. What came of a request, in a call whose playback tracker reports what was heard and cut
 * off: with one that reports nothing no yes counts, so there is no request there. And that the review
 * total no longer stands, which needs no yes, with both.
 */

const QUIET_MS = 1_500;

const NO_LONGER =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is nine hundred eighty rupees.';
const OFF_THE_BILL = /instant coffee/iu;

/** The request for the removal of the instant coffee, sent with a yes, is applied. */
async function requestApplied(call: CallThatReads): Promise<void> {
  await requestSentByVoice(call);
  await call.heardOut();
  approveAndVerify(call);
}

/** The basket is marked ready, which is heard, and then the cashier takes the tea off. */
async function editedAfterReady(call: CallThatReads): Promise<void> {
  const { register, pairing } = call.h.fakes;
  register.setState('READY');
  pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
  await call.heardOut();
  register.setState('SCANNING');
  register.setQuantity(TEA, 0);
  pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
}

interface Case {
  readonly what: string;
  readonly tracker: 'event' | 'failClosed';
  readonly happens: (call: CallThatReads) => Promise<void>;
  readonly says: RegExp | string;
}

const CASES: readonly Case[] = [
  {
    what: 'what came of a request',
    tracker: 'event',
    happens: requestApplied,
    says: OFF_THE_BILL,
  },
  ...(['event', 'failClosed'] as const).map((tracker) => ({
    what: 'that the review total no longer stands',
    tracker,
    happens: editedAfterReady,
    says: NO_LONGER,
  })),
];

/** The outcome, which the caller talks over a second after it was sent. */
async function talkedOver({
  tracker,
  happens,
  says,
}: Case): Promise<{ readonly call: CallThatReads; readonly outcome: string }> {
  const call = await callUnderWay({ tracker });
  await happens(call);
  // The outcome of a request is held for a moment, for what comes with it of the same change.
  await call.h.settle(coalesceMs(call.h));
  const [outcome, ...more] = call.fresh();
  if (outcome === undefined) throw new Error('expected the outcome');
  if (typeof says === 'string') expect(outcome).toBe(says);
  else expect(outcome).toMatch(says);
  expect(more).toEqual([]);
  call.hear(SPEECH_ON);
  await call.h.settle(1_000);
  call.hear(CALLER_ON, ...cutOff());
  return { call, outcome };
}

describe('[T12] an outcome that the caller talks over', () => {
  it.each(CASES)(
    '[T12][T13] $what, $tracker tracker: it is not said again while they still speak, but after the quiet that follows, once',
    async (one) => {
      const { call, outcome } = await talkedOver(one);
      await call.h.settle(7_000);
      expect(call.fresh()).toEqual([]);
      call.hear(CALLER_OFF);
      await call.h.settle(QUIET_MS - 1);
      expect(call.fresh()).toEqual([]);
      await call.h.settle(1);
      expect(call.fresh()[0]).toBe(outcome);
      expect(await call.heardOut()).not.toContain(outcome);
    },
  );

  it.each(CASES)(
    '[T12][T13] $what, $tracker tracker: it comes after the answer to what they said',
    async (one) => {
      const { call, outcome } = await talkedOver(one);
      await call.h.settle(3_000);
      call.hear(CALLER_OFF, prompt('How much is the rice?'));
      await call.h.settle();
      const answer = call.fresh();
      expect(answer).toHaveLength(1);
      expect(answer[0]).toMatch(/rice/iu);
      await call.h.settle(QUIET_MS);
      expect(call.fresh()[0]).toBe(outcome);
    },
  );

  it.each(CASES)(
    '[T12][F03] $what, $tracker tracker: it comes before what was scanned meanwhile, which waits for the same pause',
    async (one) => {
      const { call } = await talkedOver(one);
      call.h.fakes.register.scan(RICE);
      await call.h.settle(5_000);
      expect(call.fresh()).toEqual([]);
      call.hear(CALLER_OFF);
      const said = call.lines.length;
      await call.heardOut();
      const after = call.lines.slice(said).map(({ priority }) => priority);
      expect(after[0]).toBe('outcome');
      expect(after.slice(1)).toContain('reading');
    },
  );
});
