import { describe, expect, it } from 'vitest';

import type { Confirmation } from '../../session/index.js';
import type { OutcomeAnnouncement } from '../outcomes/types.js';
import type { ReadingDialog, ReadingLevel } from '../reading/index.js';
import {
  AFTER_MS,
  BREAD,
  TEA,
  draftRemoval,
  offerWithdrawal,
  quietMs,
  sendRemoval,
  wordsResolver,
} from './key-lines-support.js';
import { openRequest, platformError } from './spoken-facts-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * What a question that waits for its yes never holds back, in whole calls (docs/FEATURES.md, sections
 * 6.5 and 6.6; docs/TEST_PLAN.md, T06): the safety line, every outcome and what the call is told of
 * the checkout, and the lines of the consent gate. Each is said at once, past an alert or a line of the
 * reading that waits for the answer (held-by-a-question.test.ts). A yes after any of them but the
 * gate's own sends nothing: the question is read again, and the next yes counts.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea. Repeat
 * alerts are on, and a second loaf is scanned while the question waits. A call reads nothing of its
 * bill by itself here, unless the test says so.
 */

const TWO_LOAVES = 'Two loaves of bread are on the register.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const NO_BILL_DETAILS =
  'There is a connection problem. I cannot give current bill details right now.';

/** Longer than an alert waits for more changes, and shorter than the call waits for an answer. */
const A_WHILE_MS = 1_200;

const announce = (h: ConversationHarness, announcement: OutcomeAnnouncement): void => {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement });
};

/** The cashier declines the open request. */
function decline(h: ConversationHarness): void {
  const request = openRequest(h);
  h.fakes.requests.update(request.requestId, {
    status: 'DECLINED',
    decision: 'declined',
    timestamps: { ...request.timestamps, updatedAt: h.scheduler.now() },
  });
}

interface Line {
  readonly what: string;
  readonly waits: 'a request' | 'an offer to withdraw';
  /** What comes before the question. */
  readonly before?: (h: ConversationHarness) => Promise<void>;
  /** What makes the call say the line. Left out for a line that is due by itself. */
  readonly happens?: (h: ConversationHarness) => void;
  readonly says: string;
  /** What has to be over before the question can be read again. */
  readonly over?: (h: ConversationHarness) => void;
}

const MARKED_READY: Line = {
  what: 'the review total, as the cashier marks the basket ready',
  waits: 'a request',
  happens: (h) => {
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
  },
  says: 'Your basket is marked ready for checkout. Your current total is one thousand two hundred forty rupees.',
};
const EDITED_AFTER_READY: Line = {
  what: 'that the review total no longer stands, as a basket marked ready is edited',
  waits: 'a request',
  before: async (h) => {
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
    await h.settle(AFTER_MS);
  },
  happens: (h) => {
    h.fakes.register.setState('SCANNING');
    h.fakes.register.setQuantity(TEA, 0);
    announce(h, { kind: 'reviewWithdrawn' });
  },
  says: 'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand eighty rupees.',
};

const LINES: readonly Line[] = [
  MARKED_READY,
  EDITED_AFTER_READY,
  {
    what: 'the safety line, as the register stops sending the bill',
    waits: 'a request',
    happens: (h) => {
      h.fakes.register.setAvailability('stale');
    },
    says: NO_BILL_DETAILS,
    over: (h) => {
      h.fakes.register.setAvailability(null);
    },
  },
  {
    what: 'the safety line, after three errors of the platform in a row',
    waits: 'a request',
    happens: (h) => {
      for (let n = 0; n < 3; n += 1) platformError(h);
    },
    says: NO_BILL_DETAILS,
  },
  {
    what: 'an outcome that the caller had cut off, said again',
    waits: 'a request',
    before: async (h) => {
      await sendRemoval(h);
      decline(h);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([DECLINED]);
      // The caller cuts it off, and is asked the next question before the quiet that it waits for.
      h.interrupt();
      await h.settle();
    },
    says: DECLINED,
  },
  {
    what: 'that the request was not received yet',
    waits: 'an offer to withdraw',
    happens: (h) => {
      announce(h, { kind: 'receiptOutstanding', requestId: openRequest(h).requestId });
    },
    says: 'The register has not yet confirmed that your request is on the cashier’s screen.',
  },
  {
    what: 'that the basket cannot be marked ready yet',
    waits: 'an offer to withdraw',
    happens: (h) => {
      announce(h, {
        kind: 'closeBlocked',
        requestId: openRequest(h).requestId,
        action: 'ready',
      });
    },
    says: 'Your basket cannot be marked ready yet, because your request for instant coffee is still open.',
  },
];

/** Every request sent or withdrawn so far. */
const steps = (h: ConversationHarness): string[] =>
  h.trace.filter((entry) => /^facade request\.(submit|withdraw)$/u.test(entry));

const pending = (h: ConversationHarness): Confirmation | null => h.callSession.gate.pending();

/**
 * A call with repeat alerts on, and its question heard to the end. Gives the question. With a level,
 * the call reads so much of its bill by itself, and has read what it had to before that.
 */
async function asked(
  { waits, before }: Pick<Line, 'waits' | 'before'>,
  level?: ReadingLevel,
): Promise<{ h: ConversationHarness; question: string }> {
  const resolver = wordsResolver();
  let reading: ReadingDialog | undefined;
  const h = await staffedCall({
    reads: level !== undefined,
    parts: (real) => {
      ({ reading } = real);
      return { ...real, resolver };
    },
  });
  if (level !== undefined) {
    await h.settle(60_000);
    reading?.setLevel(level, h.view());
    await h.settle(60_000);
  }
  resolver.next = { kind: 'alerts', repeats: true };
  await h.utter('Tell me about repeats.');
  await h.settle(AFTER_MS);
  resolver.next = { kind: 'abandoned' };
  h.fresh();
  await before?.(h);
  h.fresh();
  if (waits === 'an offer to withdraw') {
    await sendRemoval(h);
    await offerWithdrawal(h);
  } else await draftRemoval(h);
  const question = h.said().at(-1) ?? '';
  await h.armReadback();
  return { h, question };
}

describe('[T06] what is never held while a question waits for its yes', () => {
  it.each(LINES)(
    '[T06][F05] $what, while $waits waits: said at once, past an alert that waits; the yes after it sends nothing, and the question is read again; the next one counts, once, and the alert follows',
    async ({ happens, says, over, ...line }) => {
      const { h, question } = await asked(line);
      const before = steps(h).length;
      h.fakes.register.scan(BREAD);
      happens?.(h);
      await h.settle(Math.max(A_WHILE_MS, quietMs(h)));
      expect(h.fresh(), 'between the question and the yes').toEqual([says]);
      expect(pending(h)).not.toBeNull();
      over?.(h);

      await h.utter('Yes.');
      await h.settle(quietMs(h));
      expect(steps(h)).toHaveLength(before);
      expect(h.fresh()).toEqual([expect.stringMatching(/Let me ask again\.$/u), question]);

      await h.armReadback();
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(steps(h)).toHaveLength(before + 1);
      const after = h.fresh();
      expect(after).toHaveLength(2);
      expect(after[1]).toBe(TWO_LOAVES);
    },
  );

  it.each(
    [
      {
        ...MARKED_READY,
        says: 'Your basket is marked ready for checkout. Four different items are on your bill, six units in all. Your current total is one thousand two hundred forty rupees.',
      },
      EDITED_AFTER_READY,
    ].flatMap((line) =>
      (['items', 'totals', 'nothing'] as const).map((level) => ({ ...line, level })),
    ),
  )(
    '[T06][F05][F03] in a call with $level read, $what, while $waits waits: that alone is said, and it asks nothing of its own; the yes after it sends nothing, the question is read again, and the next yes counts, once',
    async ({ happens, says, level, ...line }) => {
      const { h, question } = await asked(line, level);
      const before = steps(h).length;
      h.fakes.register.scan(BREAD);
      happens?.(h);
      await h.settle(A_WHILE_MS);
      expect(h.fresh(), 'between the question and the yes').toEqual([says]);

      await h.utter('Yes.');
      await h.settle(quietMs(h));
      expect(steps(h)).toHaveLength(before);
      expect(h.fresh()).toEqual([expect.stringMatching(/Let me ask again\.$/u), question]);

      await h.armReadback();
      await h.utter('Yes.');
      await h.settle(60_000);
      expect(steps(h)).toHaveLength(before + 1);
      // What the scan brings comes after what the yes led to, and once.
      const after = h.fresh();
      expect(after[0]).toBe('Sending your request.');
      expect(after.slice(1).filter((text) => /bread/iu.test(text))).toHaveLength(1);
    },
  );

  it.each(['a request', 'an offer to withdraw'] as const)(
    '[T06][F05] the gate asks for a yes or a no after a silence, while %s waits: past an alert that waits, and the yes after it counts',
    async (waits) => {
      const { h } = await asked({ waits });
      const before = steps(h).length;
      h.fakes.register.scan(BREAD);
      await h.settle(5_500);
      expect(h.fresh()).toEqual(['Please say yes or no.']);
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(steps(h)).toHaveLength(before + 1);
      const after = h.fresh();
      expect(after).toHaveLength(2);
      expect(after[1]).toBe(TWO_LOAVES);
    },
  );

  it('[T06][F06] the request reaches the cashier’s screen while the offer to withdraw it waits: that is said at once and ends the offer, and the alert follows both', async () => {
    const { h } = await asked({ waits: 'an offer to withdraw' });
    const before = steps(h).length;
    h.fakes.register.scan(BREAD);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    const request = openRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'DELIVERED',
      timestamps: { ...request.timestamps, updatedAt: h.scheduler.now() },
    });
    await h.settle(AFTER_MS);
    expect(pending(h)).toBeNull();
    expect(h.fresh()).toEqual([
      'Your request is on the cashier’s screen.',
      'The status of your request changed, so it was not withdrawn. You can ask for its status.',
      TWO_LOAVES,
    ]);
    expect(steps(h)).toHaveLength(before);
  });
});
