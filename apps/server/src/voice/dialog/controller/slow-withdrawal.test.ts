import type { Scheduler } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { CONSENT_ANSWER_MS } from '../../session/call/call-session.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import type { ReadingDialog, ReadingLevel } from '../reading/index.js';
import type { Resolution } from '../types.js';
import {
  AFTER_MS,
  BREAD,
  TEA,
  offerWithdrawal,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { approve } from './spoken-facts-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * A yes to an offer to withdraw, on a register that takes its time to answer (docs/FEATURES.md, F05,
 * F08 and sections 6.5 and 6.6; docs/TEST_PLAN.md, T06 and T10). What the call held back for the
 * question waits until the caller has heard whether the request was withdrawn, and for a few seconds at
 * most. Everything else goes as ever.
 */

const READY = 'Your basket is marked ready for checkout.';
const NO_LONGER =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const WITHOUT_TEA = 'Your current total is nine hundred eighty rupees.';
const TWO_LOAVES = 'Two loaves of bread are on the register.';
const NOT_CONNECTED =
  'There is a connection problem. I cannot give current bill details right now.';

/** Longer than any line waits for more changes or for a quiet moment. */
const SLOW_MS = 3_000;
const ALL_SAID_MS = 60_000;

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

interface Slow {
  /** How long the register takes to answer; null when it never does. */
  readonly afterMs: number | null;
  /** True when its step then fails. */
  readonly fails?: boolean;
  readonly level?: ReadingLevel;
}

/** A call whose request waits for the cashier, and whose offer to withdraw it was heard to its end. */
async function offered({ afterMs, fails = false, level }: Slow): Promise<Call> {
  const resolver = wordsResolver();
  let reading: ReadingDialog | undefined;
  let scheduler: Scheduler | null = null;
  const h = await staffedCall({
    reads: level !== undefined,
    parts: (real) => {
      ({ reading } = real);
      return { ...real, resolver };
    },
    withdraws: async (now) => {
      await new Promise<void>((answer) => {
        if (afterMs !== null) scheduler?.schedule(afterMs, answer);
      });
      if (fails) throw new Error('The register failed.');
      return now();
    },
  });
  ({ scheduler } = h);
  if (level !== undefined) {
    await h.settle(ALL_SAID_MS);
    reading?.setLevel(level, h.view());
    await h.settle(ALL_SAID_MS);
    h.fresh();
  }
  await sendRemoval(h);
  await h.settle(level === undefined ? 0 : ALL_SAID_MS);
  h.fresh();
  await offerWithdrawal(h);
  await h.armReadback();
  return { h, resolver };
}

/** The request as the caller is told of it. */
const statusNow = ({ h }: Call): string =>
  requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());

const marksReady = ({ h }: Call): void => {
  h.fakes.register.setState('READY');
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
};
const takesTeaOff = ({ h }: Call): void => {
  h.fakes.register.setState('SCANNING');
  h.fakes.register.setQuantity(TEA, 0);
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
};

const WITHDRAWS = [
  { by: 'a spoken yes', yes: (h: ConversationHarness) => h.utter('Yes.') },
  { by: '1', yes: (h: ConversationHarness) => Promise.resolve(h.press('1')) },
];

describe('[T06] the register takes its time to answer a withdrawal', () => {
  it.each(WITHDRAWS)(
    '[T06][F05][F08] $by, with the line at Ready held for the question: nothing until the register has answered; then that the request was withdrawn, and then that line',
    async ({ yes }) => {
      const call = await offered({ afterMs: SLOW_MS });
      const { h } = call;
      marksReady(call);
      await h.settle(1_200);
      await yes(h);
      expect(h.callSession.gate.pending()).toBeNull();
      await h.settle(SLOW_MS - 100);
      expect(h.fresh(), 'before the register has answered').toEqual([]);
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([
        statusNow(call),
        `${READY} ${TOTAL} Say repeat to hear it again.`,
      ]);
      expect(h.fakes.request.latest()?.status).toBe('WITHDRAWN');
    },
  );

  it('[T06][F05][F08] the basket is edited after Ready, and a repeat alert waits too: both come after what became of the request, in that order', async () => {
    const call = await offered({ afterMs: SLOW_MS });
    const { h, resolver } = call;
    h.press('2');
    await h.settle(AFTER_MS);
    marksReady(call);
    resolver.next = { kind: 'alerts', repeats: true };
    await h.utter('Some words of the caller.');
    await h.settle(AFTER_MS);
    h.fresh();
    await offerWithdrawal(h);
    await h.armReadback();
    h.fakes.register.scan(BREAD);
    takesTeaOff(call);
    await h.settle(1_200);
    await h.utter('Yes.');
    await h.settle(SLOW_MS - 100);
    expect(h.fresh()).toEqual([]);
    await h.settle(AFTER_MS);
    const said = h.fresh();
    expect(said).toHaveLength(3);
    expect(said[0]).toBe(statusNow(call));
    expect(said[1]).toMatch(new RegExp(`^${NO_LONGER}`, 'u'));
    expect(said[2]).toBe(TWO_LOAVES);
  });

  it('[T06][F03][F08] in a call that reads its bill, an item scanned before the yes, and one after it: both are read after what became of the request', async () => {
    const call = await offered({ afterMs: SLOW_MS, level: 'items' });
    const { h } = call;
    h.fakes.register.scan(BREAD);
    await h.settle(1_200);
    await h.utter('Yes.');
    await h.settle(1_000);
    h.fakes.register.scan(TEA);
    await h.settle(SLOW_MS - 1_100);
    expect(h.fresh()).toEqual([]);
    await h.settle(ALL_SAID_MS);
    const said = h.fresh();
    expect(said[0]).toBe(statusNow(call));
    expect(said.slice(1)).toEqual([
      'Bread, two loaves now, two hundred rupees, and tea, two boxes now, three hundred twenty rupees.',
      'Your current total is one thousand four hundred rupees.',
    ]);
  });

  it.each([
    { what: 'refuses, as the cashier has approved the request', fails: false },
    { what: 'fails', fails: true },
  ])(
    '[T06][F05][F08] the register $what: the caller hears that first, and then the line that was held',
    async ({ fails }) => {
      const call = await offered({ afterMs: SLOW_MS, fails });
      const { h } = call;
      marksReady(call);
      await h.settle(1_200);
      await h.utter('Yes.');
      if (!fails) approve(h);
      await h.settle(SLOW_MS - 100);
      expect(h.fresh()).toEqual([]);
      await h.settle(AFTER_MS);
      const said = h.fresh();
      expect(said).toHaveLength(2);
      expect(said[0]).toMatch(/not withdrawn|cannot be withdrawn|could not/iu);
      expect(said[1]).toMatch(new RegExp(`^${READY}`, 'u'));
    },
  );
});

describe('[T06] the wait for that answer has an end, and holds nothing else', () => {
  it('[T06][F05][F08] the register never answers: what was held goes after a few seconds', async () => {
    const call = await offered({ afterMs: null });
    const { h } = call;
    marksReady(call);
    await h.settle(1_200);
    h.press('1');
    await h.settle(CONSENT_ANSWER_MS - 1);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(h.fresh()).toEqual([expect.stringMatching(new RegExp(`^${READY}`, 'u'))]);
  });

  it('[T06][F05][F08] it answers after that: the caller still hears what became of the request, once', async () => {
    const call = await offered({ afterMs: CONSENT_ANSWER_MS + 2_000 });
    const { h } = call;
    marksReady(call);
    await h.settle(1_200);
    h.press('1');
    await h.settle(CONSENT_ANSWER_MS);
    h.fresh();
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([statusNow(call)]);
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06][F05] what the caller asks meanwhile is answered at once, and so is the loss of the connection', async () => {
    const call = await offered({ afterMs: SLOW_MS });
    const { h, resolver } = call;
    marksReady(call);
    await h.settle(1_200);
    h.press('1');
    await h.settle(200);
    resolver.next = { kind: 'query', question: { field: 'total' } } satisfies Resolution;
    await h.utter('Some words of the caller.');
    await h.settle(100);
    expect(h.fresh()).toEqual([TOTAL]);
    h.fakes.register.setAvailability('stale');
    await h.settle(100);
    expect(h.fresh()).toEqual([NOT_CONNECTED]);
  });

  it('[T06] the call ends meanwhile: nothing more is said, and no timer of it is left', async () => {
    const call = await offered({ afterMs: null });
    const { h } = call;
    marksReady(call);
    await h.settle(1_200);
    h.press('1');
    await h.settle(200);
    h.hangUp();
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([]);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[T06][F05][F08] once the answer was told nothing is held any more: the next line at Ready and the next edit are said at once', async () => {
    const call = await offered({ afterMs: SLOW_MS });
    const { h } = call;
    await h.utter('Yes.');
    await h.settle(SLOW_MS);
    expect(h.fresh()).toEqual([statusNow(call)]);
    marksReady(call);
    await h.settle(500);
    expect(h.fresh()).toEqual([expect.stringMatching(new RegExp(`^${READY}`, 'u'))]);
    takesTeaOff(call);
    await h.settle(500);
    expect(h.fresh()).toEqual([`${NO_LONGER} ${WITHOUT_TEA}`]);
  });
});
