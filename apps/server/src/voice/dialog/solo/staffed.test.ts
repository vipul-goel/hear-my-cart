import { describe, expect, it } from 'vitest';

import {
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from '../controller/test-support.js';
import type { SoloDialog } from './index.js';
import {
  COFFEE_GONE,
  FINISHED,
  GUIDANCE,
  announce,
  approve,
  ended,
  heardAll,
  logged,
  openRequest,
  verify,
} from './test-support.js';

/*
 * A staffed call never hears a word of the solo dialog and never ends by its quiet (docs/FEATURES.md,
 * F06, "Solo mode"; docs/EDGE_CASES.md, EC-SOLO-19). The same staffed call is run with the solo
 * dialog that every call is built with, and with one that fails the test when anything reaches it:
 * both say, send and log the same.
 */

const TEN_MINUTES = 600_000;

/** A solo dialog that nothing may reach: each call into it is written down. */
function untouched(): { readonly dialog: SoloDialog; readonly calls: string[] } {
  const calls: string[] = [];
  const note = (name: string) => (): void => {
    calls.push(name);
  };
  return {
    dialog: {
      started: note('started'),
      heard: note('heard'),
      reviewTotalSaid: note('reviewTotalSaid'),
      input: note('input'),
      stop: note('stop'),
    },
    calls,
  };
}

/**
 * 8 and 9, a request verified, one reviewed with no change, 8 and 9 again, the review total, its
 * repeat, and ten minutes of quiet after each. Returns what was said at each step.
 */
async function wholeCall(h: ConversationHarness): Promise<string[][]> {
  const steps: string[][] = [];
  const step = async (): Promise<void> => {
    await h.settle(TEN_MINUTES);
    heardAll(h);
    steps.push(h.fresh());
  };
  h.press('89');
  await step();
  await sendRemovalOfFirstItem(h);
  h.fresh();
  approve(h);
  verify(h);
  await step();
  await sendRemovalOfFirstItem(h);
  h.fresh();
  h.fakes.requests.update(openRequest(h).requestId, { status: 'REVIEWED_NO_CHANGE' });
  await step();
  h.press('89');
  await step();
  h.fakes.register.setState('READY');
  announce(h, { kind: 'basketReady' });
  await step();
  h.press('7');
  await step();
  return steps;
}

describe('[F06][T02] a staffed call hears nothing of the solo dialog', () => {
  it('[F06][T02] 8, 9, resolved requests, the review total, its repeat and ten minutes of quiet: the call’s own lines alone, and no end', async () => {
    const h = await staffedCall();
    const steps = await wholeCall(h);
    const total =
      'Your basket is marked ready for checkout. Your current total is six hundred sixty rupees. Say repeat to hear it again.';
    expect(steps[0], '8 and 9').toEqual([]);
    expect(steps[1], 'verified').toEqual([COFFEE_GONE]);
    expect(steps[2], 'reviewed').toHaveLength(1);
    expect(steps[3], '8 and 9 again').toEqual([]);
    expect(steps[4], 'the review total').toEqual([total]);
    expect(steps[5], 'its repeat').toEqual([total]);
    expect(ended(h)).toBe(false);
    expect(h.said()).not.toContain(GUIDANCE);
    expect(h.said()).not.toContain(FINISHED);
    expect(h.trace.filter((entry) => entry.includes('solo'))).toEqual([]);

    const solo = untouched();
    const other = await staffedCall({ parts: (real) => ({ ...real, solo: solo.dialog }) });
    expect(await wholeCall(other)).toEqual(steps);
    expect(solo.calls).toEqual([]);
    expect(other.types()).toEqual(h.types());
    expect(other.queued.map(({ priority }) => priority)).toEqual(
      h.queued.map(({ priority }) => priority),
    );
    expect(logged(other)).toEqual(logged(h));
    h.hangUp();
    other.hangUp();
    expect(solo.calls).toEqual([]);
  });
});
