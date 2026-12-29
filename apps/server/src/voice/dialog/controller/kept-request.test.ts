import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { RequestFacade } from '../../../services/facade.js';
import { PLATFORM_ERROR, inbound } from '../../session/playback/test-support.js';
import { createDraftDialog } from '../draft/index.js';
import {
  hearToTheEnd,
  offerWithdrawal,
  pressKey,
  sayWords,
  saidWithin,
  sendRemoval,
  wordsResolver,
} from './key-lines-support.js';
import {
  REPEATS,
  breadAlert,
  cashierDeclines,
  readyRefused,
  repeatAlertsOn,
  riceRemoval,
  sendHeard,
  statusNow,
  type Call,
} from './menu-repeat-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * The line that says that a request was not withdrawn, asked for again (docs/FEATURES.md, F05 and
 * sections 6.2, 6.5 and 6.6; docs/TEST_PLAN.md, T06). The offer to withdraw came to nothing: by a no
 * or a 2, by its time, or as the status of the request changed. The line is said again only while
 * that request is open and not approved. Once it has been withdrawn, approved or closed, or another
 * request was sent after it, 7 and a repeat asked for in speech say the status of the latest request
 * in its place, whatever was said in between; and when the request cannot be read, they say nothing
 * that is untrue. The same holds for a copy of the line that the call sends again by itself after a
 * platform error.
 */

const KEPT = 'Your request was not withdrawn and is still open.';
const TIMED_OUT = 'The offer to withdraw timed out. Your request was not withdrawn.';
const NOT_WITHDRAWN = /not withdrawn|still open/u;
const APPROVED = 'Approved. I’m waiting for the register.';

interface KeptCall extends Call {
  readonly h: ConversationHarness;
}

/** How the offer to withdraw comes to nothing while the request stays open, and what is said. */
const KEEP: readonly {
  readonly how: string;
  readonly line: string;
  readonly keep: (h: ConversationHarness) => Promise<readonly string[]>;
}[] = [
  { how: 'a 2', line: KEPT, keep: (h) => pressKey(h, '2') },
  {
    how: 'a no',
    line: KEPT,
    keep: async (h) => {
      await h.utter('No.');
      await h.settle();
      return h.fresh();
    },
  },
  {
    how: 'the end of its time',
    line: TIMED_OUT,
    // In the silence until then the caller is asked for a yes or a no.
    keep: async (h) => (await saidWithin(h, 45_000)).slice(-1),
  },
];

/**
 * A staffed call with repeat alerts on and the removal of the coffee sent, whose offer to withdraw
 * was heard to its end and came to nothing: the line for that was said last.
 */
async function kept(keep: (typeof KEEP)[number]): Promise<KeptCall> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  const c: KeptCall = { h, resolver, mode: 'staffed' };
  await repeatAlertsOn(c);
  await sendRemoval(h);
  await offerWithdrawal(h);
  await hearToTheEnd(h);
  expect(await keep.keep(h), 'the line that it was not withdrawn').toEqual([keep.line]);
  h.tracker.finish();
  return c;
}

const openNow = (h: ConversationHarness): Request => {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected the request open');
  return open;
};

/** The cashier approves the request, which alone is not said. */
function approve(h: ConversationHarness): void {
  const { requestId, timestamps } = openNow(h);
  const now = h.scheduler.now();
  h.fakes.requests.update(requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...timestamps, approvedAt: now, updatedAt: now },
  });
}

/** What becomes of the request after that; everything said for it is heard to its end. */
const THEN: readonly {
  readonly then: string;
  readonly status: Request['status'];
  readonly happens: (c: KeptCall) => Promise<void>;
}[] = [
  {
    then: 'withdrawn after all',
    status: 'WITHDRAWN',
    happens: async ({ h }) => {
      await offerWithdrawal(h);
      await hearToTheEnd(h);
      expect(await pressKey(h, '1')).toEqual([statusNow(h)]);
    },
  },
  {
    then: 'approved',
    status: 'APPROVED_PENDING',
    happens: async ({ h }) => {
      approve(h);
      expect(await saidWithin(h, 1_000)).toEqual([]);
      expect(statusNow(h)).toBe(APPROVED);
    },
  },
  { then: 'closed', status: 'DECLINED', happens: ({ h }) => cashierDeclines(h) },
];

const CASES = REPEATS.flatMap((repeat) =>
  KEEP.map((keep) => ({ by: repeat.by, how: keep.how, repeat, keep })),
);

describe('[T06][F05] the line that a request was not withdrawn, asked for again', () => {
  it.each(CASES)(
    '[T06][F05] kept by $how: while the request is open $by says it again, each time, also after an alert',
    async ({ repeat, keep }) => {
      const c = await kept(keep);
      expect(await repeat.ask(c)).toEqual([keep.line]);
      expect(await repeat.ask(c)).toEqual([keep.line]);
      await breadAlert(c.h);
      expect(await repeat.ask(c)).toEqual([keep.line]);
    },
  );

  it.each(CASES.flatMap((row) => THEN.map((then) => ({ ...row, ...then }))))(
    '[T06][F05] kept by $how, and then $then: $by says how the request stands, each time, with nothing or an alert in between',
    async ({ repeat, keep, happens, status }) => {
      const plain = await kept(keep);
      await happens(plain);
      const before = await kept(keep);
      await breadAlert(before.h);
      await happens(before);
      const after = await kept(keep);
      await happens(after);
      await breadAlert(after.h);
      for (const c of [plain, before, after]) {
        expect(c.h.fakes.request.latest()?.status).toBe(status);
        const words = statusNow(c.h);
        expect(words).not.toMatch(NOT_WITHDRAWN);
        expect(await repeat.ask(c)).toEqual([words]);
        expect(await repeat.ask(c)).toEqual([words]);
      }
    },
  );

  it.each(CASES)(
    '[T06][F05] kept by $how, and another request sent since: $by says the status of that one, also after another line, and never the line about the first',
    async ({ repeat, keep }) => {
      const c = await kept(keep);
      const { h } = c;
      await cashierDeclines(h);
      c.resolver.next = riceRemoval(h);
      await sayWords(h, 'Please change my bill.');
      await sendHeard(h);
      expect(h.fakes.requests.sent()).toHaveLength(2);
      expect(await repeat.ask(c)).toEqual([statusNow(h)]);
      await readyRefused(h);
      expect(await repeat.ask(c)).toEqual([statusNow(h)]);
      await breadAlert(h);
      expect(await repeat.ask(c)).toEqual([statusNow(h)]);
    },
  );

  it('[T06][F05] a copy that the call sends again after a platform error: the line while it holds, and the status once the request was approved', async () => {
    for (const approved of [false, true]) {
      const resolver = wordsResolver();
      const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
      await sendRemoval(h);
      await offerWithdrawal(h);
      await hearToTheEnd(h);
      expect(await pressKey(h, '2')).toEqual([KEPT]);
      if (approved) approve(h);
      h.callSession.onMessage(inbound(PLATFORM_ERROR));
      await h.settle(5_000);
      expect(h.fresh()).toEqual([approved ? APPROVED : KEPT]);
    }
  });
});

describe('[T06][F05] when the request cannot be read', () => {
  it.each(REPEATS)(
    '[T06][F05] $by says nothing that is untrue of it, and the line again once it can be read and still holds',
    async (repeat) => {
      let readable = true;
      const read = <T>(value: () => T): T => {
        if (!readable) throw new Error('The request cannot be read.');
        return value();
      };
      const resolver = wordsResolver();
      const h = await staffedCall({
        parts: (real, deps) => {
          const { request } = deps.facades;
          // The conversation reads the requests through the same facade.
          const unreadable: RequestFacade = {
            ...request,
            open: () => read(() => request.open()),
            latest: () => read(() => request.latest()),
          };
          Object.assign(deps.facades, { request: unreadable });
          return { ...real, resolver, draft: createDraftDialog(deps) };
        },
      });
      const c: KeptCall = { h, resolver, mode: 'staffed' };
      await sendRemoval(h);
      await offerWithdrawal(h);
      await hearToTheEnd(h);
      expect(await pressKey(h, '2')).toEqual([KEPT]);
      h.tracker.finish();
      readable = false;
      expect(await repeat.ask(c)).toEqual([]);
      readable = true;
      expect(await repeat.ask(c)).toEqual([KEPT]);
    },
  );
});
