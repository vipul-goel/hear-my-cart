import {
  OPEN_REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketView } from '../../../services/facade.js';
import type { FlowSession } from '../../session/index.js';
import { sendRemovalOfFirstItem, soloCall } from '../controller/test-support.js';
import type { OutcomeAnnouncement, OutcomeWords } from '../outcomes/types.js';
import type { DialogDeps } from '../types.js';
import { createSoloDialog, type SoloDialog } from './index.js';
import { FINISHED, GUIDANCE, HOUR, QUIET, openRequest } from './test-support.js';
import { ASK_ANOTHER, SOLO_FINISHED } from './words.js';

/*
 * The solo dialog by itself (docs/FEATURES.md, F06, "Solo mode"; the contract is `index.ts`): the
 * words it gives for each announcement, when it gives them no words, and its countdown, with a
 * facade, a gate and an estimate of the speaking time that the test drives. What a whole call says
 * is tested beside this file: `after-request.test.ts`, `closing-quiet.test.ts` and
 * `staffed.test.ts`.
 */

const READY = { available: true, state: 'READY' } as BasketView;

function broken(): never {
  throw new Error('a fault whose words no log line may hold');
}

/** What the dialog reads. The test changes it. */
interface World {
  spokenBy: number;
  over: () => boolean;
  pending: () => unknown;
  open: () => unknown;
  view: () => BasketView;
  /** How many lines wait in the speech queue. */
  waiting: () => number;
}

interface Alone {
  readonly dialog: SoloDialog;
  readonly world: World;
  /** The words given so far, oldest first. */
  readonly given: OutcomeWords[];
  readonly scheduler: Awaited<ReturnType<typeof soloCall>>['scheduler'];
  readonly events: () => unknown[];
  /** A request of a call, closed or open as the test says. */
  readonly request: Request;
  /** How many timers of the dialog are waiting. */
  readonly timers: () => number;
}

async function alone(): Promise<Alone> {
  const h = await soloCall();
  await sendRemovalOfFirstItem(h);
  const request = openRequest(h);
  h.hangUp();
  await h.settle(HOUR);
  const before = h.scheduler.pendingCount();
  const world: World = {
    spokenBy: h.scheduler.now(),
    over: () => false,
    pending: () => null,
    open: () => null,
    view: () => READY,
    waiting: () => 0,
  };
  const { facades } = h.deps;
  const deps = {
    ...h.deps,
    facades: {
      ...facades,
      query: { ...facades.query, view: () => world.view() },
      request: { ...facades.request, open: () => world.open() },
    },
  } as DialogDeps;
  const session = {
    get ended(): boolean {
      return world.over();
    },
    gate: { pending: () => world.pending() },
    speech: { waiting: () => world.waiting() },
  } as unknown as FlowSession;
  const given: OutcomeWords[] = [];
  const dialog = createSoloDialog(deps);
  dialog.started({
    session,
    spokenBy: () => world.spokenBy,
    say: (words) => {
      given.push(words);
    },
  });
  const loggedBefore = h.capture.records().length;
  return {
    dialog,
    world,
    given,
    scheduler: h.scheduler,
    events: () =>
      h.capture
        .records()
        .slice(loggedBefore)
        .map(({ event }) => event),
    request,
    timers: () => h.scheduler.pendingCount() - before,
  };
}

const status = (request: Request, now: RequestStatus): OutcomeAnnouncement => ({
  kind: 'requestStatus',
  request: { ...request, status: now },
});

/** The one line of the words given last, rendered as the queue would. */
function rendered(a: Alone, keyed = true): string {
  const [line] = a.given.at(-1)?.lines ?? [];
  if (line === undefined) throw new Error('expected a line');
  return line.render(keyed, () => READY);
}

describe('[F06] the words of the solo dialog', () => {
  it('[F06] are these two lines, and neither says paid or payment', () => {
    expect(ASK_ANOTHER).toBe(GUIDANCE);
    expect(SOLO_FINISHED).toBe(FINISHED);
    expect(`${ASK_ANOTHER} ${SOLO_FINISHED}`).not.toMatch(/paid|pay/i);
  });

  it.each([...TERMINAL_REQUEST_STATUSES])(
    '[F06] a request closed as %s: one line, an outcome for the linked call, and the call stays',
    async (closed) => {
      const a = await alone();
      a.dialog.heard(status(a.request, closed));
      expect(a.given).toHaveLength(1);
      expect(a.given[0]).toMatchObject({
        lines: [{ priority: 'outcome', place: 'linked' }],
        then: 'stay',
      });
      expect(a.given[0]?.lines[0]?.coalesceKey).toBeUndefined();
      expect(rendered(a)).toBe(GUIDANCE);
      expect(a.timers(), 'no countdown').toBe(0);
    },
  );

  it('[F06] a request still open, whatever its state, and every other announcement: no words, and no countdown', async () => {
    const a = await alone();
    const { requestId } = a.request;
    const others: readonly OutcomeAnnouncement[] = [
      ...OPEN_REQUEST_STATUSES.map((open) => status(a.request, open)),
      { kind: 'receiptOutstanding', requestId },
      { kind: 'approvedWaiting', requestId },
      { kind: 'closeBlocked', requestId, action: 'ready' },
      { kind: 'basketReady' },
      { kind: 'reviewWithdrawn' },
      { kind: 'checkoutCompleted' },
    ];
    for (const announcement of others) a.dialog.heard(announcement);
    expect(a.timers()).toBe(0);
    await a.scheduler.advanceByAsync(HOUR);
    expect(a.given).toEqual([]);
  });
});

describe('[F06] the line after a resolved request gives no words where 8 would not do what it says', () => {
  const LEFT_OUT: readonly { name: string; happens: (a: Alone) => void; keyed?: boolean }[] = [
    { name: 'the call has left the linked call', happens: () => undefined, keyed: false },
    {
      name: 'a request is open',
      happens: (a) => {
        a.world.open = () => a.request;
      },
    },
    {
      name: 'the open request cannot be read',
      happens: (a) => {
        a.world.open = broken;
      },
    },
    {
      name: 'a review total was announced since, and waits to be said',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 1;
      },
    },
    {
      name: 'a review total was announced since, and the queue cannot be read',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = broken;
      },
    },
    {
      name: 'one was announced and said since, and another was announced and waits',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.dialog.reviewTotalSaid();
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 1;
      },
    },
    {
      // The corner that stays: the dialog is not told of such a review total.
      name: 'one was announced since and said without its offer, or never said, and another line waits',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 1;
      },
    },
    {
      name: 'the dialog was stopped',
      happens: (a) => {
        a.dialog.stop();
      },
    },
  ];

  it.each(LEFT_OUT)('[F06] $name', async ({ happens, keyed }) => {
    const a = await alone();
    a.dialog.heard(status(a.request, 'VERIFIED'));
    happens(a);
    expect(rendered(a, keyed)).toBe('');
  });

  const SAID: readonly { name: string; happens: (a: Alone) => void }[] = [
    { name: 'another line waits, and no review total was announced', happens: () => undefined },
    {
      name: 'the review total announced since has been said, and another line waits',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.dialog.reviewTotalSaid();
      },
    },
    {
      name: 'the review total announced since was not told as said, and nothing waits any more',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 0;
      },
    },
  ];

  it.each(SAID)('[F06] but has its words when $name', async ({ happens }) => {
    const a = await alone();
    a.world.waiting = () => 1;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    happens(a);
    expect(rendered(a)).toBe(GUIDANCE);
  });

  it('[F06] a review total that was not told as said keeps it out, while another line waits, until one is next told as said; a line queued after that review total is not kept out', async () => {
    const a = await alone();
    a.world.waiting = () => 1;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    const first = a.given.at(-1)?.lines[0];
    a.dialog.heard({ kind: 'basketReady' });
    expect(first?.render(true, () => READY)).toBe('');
    a.dialog.heard(status(a.request, 'EXPIRED'));
    expect(rendered(a), 'the line of a later request').toBe(GUIDANCE);
    expect(
      first?.render(true, () => READY),
      'still',
    ).toBe('');
    a.dialog.reviewTotalSaid();
    expect(first?.render(true, () => READY)).toBe(GUIDANCE);
  });

  it('[F06] a review total announced before the request closed does not count', async () => {
    const a = await alone();
    a.world.waiting = () => 1;
    a.dialog.heard({ kind: 'basketReady' });
    a.dialog.heard(status(a.request, 'REVIEWED_NO_CHANGE'));
    expect(rendered(a)).toBe(GUIDANCE);
  });
});

describe('[F06] the countdown of the closing quiet', () => {
  /** The review total was said, and takes 5 seconds to speak. */
  async function counting(): Promise<Alone> {
    const a = await alone();
    a.world.spokenBy = a.scheduler.now() + 5_000;
    a.dialog.reviewTotalSaid();
    expect(a.timers()).toBe(1);
    return a;
  }

  it('[F06] gives the closing words and the end exactly the quiet after the total was spoken, once', async () => {
    const a = await counting();
    await a.scheduler.advanceByAsync(5_000 + QUIET - 1);
    expect(a.given).toEqual([]);
    await a.scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
    expect(a.given[0]).toMatchObject({ lines: [{ priority: 'answer' }], then: 'end' });
    expect(rendered(a)).toBe(FINISHED);
    expect(a.events()).toEqual(['soloQuietOver']);
    expect(a.timers()).toBe(0);
    await a.scheduler.advanceByAsync(HOUR);
    expect(a.given).toHaveLength(1);
  });

  it('[F06] counts from now when everything said has been spoken already', async () => {
    const a = await alone();
    a.world.spokenBy = a.scheduler.now() - 60_000;
    a.dialog.reviewTotalSaid();
    await a.scheduler.advanceByAsync(QUIET - 1);
    expect(a.given).toEqual([]);
    await a.scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
  });

  it('[F06] waits on for what was said meanwhile, each time again', async () => {
    const a = await counting();
    const { scheduler, world } = a;
    for (const more of [1, 7_000]) {
      world.spokenBy += more;
      const over = world.spokenBy + QUIET;
      await scheduler.advanceByAsync(over - 1 - scheduler.now());
      expect(a.given).toEqual([]);
      expect(a.timers(), 'one countdown').toBe(1);
    }
    await scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
  });

  it('[F06] a new review total starts it afresh: one countdown at a time', async () => {
    const a = await counting();
    const { scheduler, world } = a;
    await scheduler.advanceByAsync(5_000 + QUIET - 1);
    world.spokenBy = scheduler.now() + 5_000;
    a.dialog.reviewTotalSaid();
    expect(a.timers()).toBe(1);
    await scheduler.advanceByAsync(5_000 + QUIET - 1);
    expect(a.given).toEqual([]);
    await scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
  });

  it.each(['input', 'stop'] as const)(
    '[F06] %s cancels it: no timer is left, and nothing is said',
    async (method) => {
      const a = await counting();
      await a.scheduler.advanceByAsync(5_000 + QUIET - 1);
      a.dialog[method]();
      expect(a.timers()).toBe(0);
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given).toEqual([]);
    },
  );

  it('[F06] after stop a review total starts none', async () => {
    const a = await alone();
    a.dialog.stop();
    a.dialog.reviewTotalSaid();
    expect(a.timers()).toBe(0);
  });

  const DROPPED: readonly { name: string; change: (a: Alone) => void; fault?: boolean }[] = [
    { name: 'the call is over', change: ({ world }) => (world.over = () => true) },
    {
      name: 'a confirmation waits for its key',
      change: ({ world }) => (world.pending = () => ({})),
    },
    { name: 'a request is open', change: (a) => (a.world.open = () => a.request) },
    {
      name: 'the checkout is scanning again',
      change: ({ world }) =>
        (world.view = () => ({ available: true, state: 'SCANNING' }) as BasketView),
    },
    {
      name: 'the checkout is closed',
      change: ({ world }) =>
        (world.view = () => ({ available: true, state: 'CLOSED' }) as BasketView),
    },
    {
      name: 'the bill is not available',
      change: ({ world }) => (world.view = () => ({ available: false, reason: 'gap' })),
    },
    {
      name: 'the gate cannot be read',
      change: ({ world }) => (world.pending = broken),
      fault: true,
    },
    {
      name: 'the request cannot be read',
      change: ({ world }) => (world.open = broken),
      fault: true,
    },
    { name: 'the bill cannot be read', change: ({ world }) => (world.view = broken), fault: true },
  ];

  it.each(DROPPED)(
    '[F06] over while $name: nothing is said, the countdown is dropped for good, its callback does not throw, and the next review total starts a new one',
    async ({ change, fault = false }) => {
      const a = await counting();
      const held = { ...a.world };
      change(a);
      // A callback that throws would be thrown from the advance.
      await a.scheduler.advanceByAsync(5_000 + QUIET);
      expect(a.timers()).toBe(0);
      expect(a.events()).toEqual(fault ? ['soloQuietFailed'] : []);
      Object.assign(a.world, held);
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given, 'not by itself').toEqual([]);
      a.dialog.reviewTotalSaid();
      await a.scheduler.advanceByAsync(QUIET);
      expect(a.given).toHaveLength(1);
    },
  );

  describe('[F06][F10] a line reported as finished', () => {
    /** Reports a line; the lines said have then been spoken in `left` ms. */
    const reported = (a: Alone, left = 0): void => {
      a.world.spokenBy = a.scheduler.now() + left;
      a.dialog.lineFinished?.();
    };

    it.each([0, 3_000])(
      '[F06][F10] brings a running countdown forward, with %s ms of lines after it still to be spoken: the end comes a quiet after them, once',
      async (left) => {
        const a = await counting();
        await a.scheduler.advanceByAsync(1_000);
        reported(a, left);
        expect(a.timers(), 'one countdown').toBe(1);
        expect(a.given).toEqual([]);
        expect(a.events()).toEqual([]);
        await a.scheduler.advanceByAsync(left + QUIET - 1);
        expect(a.given).toEqual([]);
        await a.scheduler.advanceByAsync(1);
        expect(a.given).toHaveLength(1);
        expect(a.given[0]?.then).toBe('end');
        expect(a.events()).toEqual(['soloQuietOver']);
        await a.scheduler.advanceByAsync(HOUR);
        expect(a.given).toHaveLength(1);
      },
    );

    it('[F06][F10] in the last millisecond, again and again: a whole quiet from the last report, also where the time it counts from is long past', async () => {
      const a = await counting();
      await a.scheduler.advanceByAsync(5_000 + QUIET - 1);
      for (const left of [0, -60_000]) {
        reported(a, left);
        await a.scheduler.advanceByAsync(QUIET - 1);
        expect(a.given).toEqual([]);
        expect(a.timers()).toBe(1);
      }
      await a.scheduler.advanceByAsync(1);
      expect(a.given).toHaveLength(1);
    });

    it('[F06][F10] starts no countdown: not before a review total, not after the caller cancelled one, not after one was dropped, and not after the end or stop', async () => {
      const before = await alone();
      reported(before);
      expect(before.timers(), 'before a review total').toBe(0);

      const cancelled = await counting();
      cancelled.dialog.input();
      reported(cancelled);
      expect(cancelled.timers(), 'cancelled').toBe(0);

      const dropped = await counting();
      dropped.world.open = () => dropped.request;
      await dropped.scheduler.advanceByAsync(5_000 + QUIET);
      dropped.world.open = () => null;
      reported(dropped);
      expect(dropped.timers(), 'dropped').toBe(0);

      const stopped = await counting();
      stopped.dialog.stop();
      reported(stopped);
      expect(stopped.timers(), 'stopped').toBe(0);

      for (const a of [before, cancelled, dropped, stopped]) {
        await a.scheduler.advanceByAsync(HOUR);
        expect(a.given).toEqual([]);
        expect(a.events()).toEqual([]);
      }

      const over = await counting();
      await over.scheduler.advanceByAsync(5_000 + QUIET);
      reported(over);
      expect(over.timers(), 'after the end').toBe(0);
      expect(over.given).toHaveLength(1);
    });

    it.each(DROPPED)(
      '[F06][F10] and the countdown it brought forward ends no call while $name',
      async ({ change, fault = false }) => {
        const a = await counting();
        reported(a);
        change(a);
        await a.scheduler.advanceByAsync(HOUR);
        expect(a.given).toEqual([]);
        expect(a.timers()).toBe(0);
        expect(a.events()).toEqual(fault ? ['soloQuietFailed'] : []);
      },
    );
  });
});
