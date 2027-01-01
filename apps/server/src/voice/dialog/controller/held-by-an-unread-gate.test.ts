import { afterEach, describe, expect, it, vi } from 'vitest';

import type * as GateModule from '../../session/gate/index.js';
import type { Resolution } from '../types.js';
import {
  AFTER_MS,
  BREAD,
  draftRemoval,
  offerWithdrawal,
  quietMs,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * What a whole call says by itself while its consent gate cannot say whether a question waits
 * (docs/TEST_PLAN.md, T06 and T13). A value that was just said is corrected all the same, since a false
 * amount is worse than a question that is read again. An optional alert waits until the gate can be
 * read. The gate never fails as far as is known: here its one read, whether something is pending, is
 * made to. Everything else is the call's own.
 */

/** True while the gate of every call here cannot say whether a confirmation is pending. */
const unread = vi.hoisted(() => ({ now: false }));

vi.mock('../../session/gate/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof GateModule>();
  const createGate: typeof real.createGate = (...given) => {
    const gate = real.createGate(...given);
    return Object.freeze({
      ...gate,
      pending: () => {
        if (unread.now) throw new Error('The gate cannot be read.');
        return gate.pending();
      },
    });
  };
  return { ...real, createGate };
});

afterEach(() => {
  unread.now = false;
});

const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_WITH_BREAD = 'Your current total is one thousand two hundred forty rupees.';
const TWO_LOAVES = 'Two loaves of bread are on the register.';

/** Longer than an alert and a correction wait for more changes. */
const A_WHILE_MS = 1_200;
/** Longer than the call waits before it asks the gate again. */
const ASKED_AGAIN_MS = 1_500;

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** A linked call with repeat alerts on, which was then told its total. */
async function toldTotal({ paused = false, open = false } = {}): Promise<Call> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  const alerts: Resolution = { kind: 'alerts', repeats: true };
  resolver.next = alerts;
  await h.utter('Tell me about repeats.');
  await h.settle(AFTER_MS);
  resolver.next = { kind: 'abandoned' };
  h.fresh();
  if (open) await sendRemoval(h);
  if (paused) {
    h.press('*');
    await h.settle();
    h.fresh();
  }
  h.press('3');
  await h.settle();
  expect(h.fresh()).toEqual([TOTAL]);
  return { h, resolver };
}

const requestsSent = ({ h }: Call): number =>
  h.trace.filter((entry) => entry === 'facade request.submit').length;

describe('[T06][T13] the consent gate cannot say whether a question waits', () => {
  it('[T06][T13][F03] with none waiting: a total that was just said is corrected, and an alert about the same scan waits until the gate can be read, and then goes by itself', async () => {
    const call = await toldTotal();
    const { h } = call;
    unread.now = true;
    h.fakes.register.scan(BREAD);
    await h.settle(30_000);
    expect(h.fresh()).toEqual([TOTAL_WITH_BREAD]);
    unread.now = false;
    await h.settle(ASKED_AGAIN_MS);
    expect(h.fresh()).toEqual([TWO_LOAVES]);
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06][T13][F05] with a request waiting: the correction is said, the yes after it sends nothing, and the question is read again; the next yes sends it once, and the alert follows', async () => {
    const call = await toldTotal();
    const { h } = call;
    await draftRemoval(h);
    const question = h.said().at(-1);
    await h.armReadback();
    unread.now = true;
    h.fakes.register.scan(BREAD);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([TOTAL_WITH_BREAD]);
    unread.now = false;

    await h.utter('Yes.');
    await h.settle(quietMs(h));
    expect(requestsSent(call)).toBe(0);
    expect(h.fresh()).toEqual(['Nothing was sent yet. Let me ask again.', question]);
    await h.armReadback();
    await h.utter('Yes.');
    await h.settle(AFTER_MS);
    expect(requestsSent(call)).toBe(1);
    const after = h.fresh();
    expect(after).toHaveLength(2);
    expect(after[1]).toBe(TWO_LOAVES);
  });

  it('[T06][T13][T12] with an offer waiting and speech paused: the correction is said, as an answer', async () => {
    const { h } = await toldTotal({ open: true, paused: true });
    await offerWithdrawal(h);
    unread.now = true;
    h.fakes.register.scan(BREAD);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([TOTAL_WITH_BREAD]);
    unread.now = false;
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
  });
});
